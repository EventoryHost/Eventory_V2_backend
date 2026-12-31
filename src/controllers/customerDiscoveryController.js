import mongoose from "mongoose";
import Package from "../models/Package.js";
import Vendor from "../models/Vendor.js";
import Review from "../models/Review.js";
import Booking from "../models/Booking.js";
import { PUBLIC_VENDOR_FIELDS } from "../utils/publicFields.js";
import { utcDayRange } from "../utils/dateRange.js";
import { computeAvailability, computeSlotsForDate } from "../utils/packageAvailability.js";
import { checkServiceability, describeVendorAreas, extractPincode, listServiceableCities, lookupPincode, searchLocations } from "../utils/serviceability.js";
import { serviceAreaRegexClauses } from "../utils/serviceAreas.js";
import { findServiceArea, isKnownServiceArea } from "../data/serviceLocalities.js";
import { round2 } from "../utils/money.js";
import { resolveVendorForPackage } from "../utils/resolveVendor.js";
import { buildGroupFilter, normalizeGroupId } from "../utils/packageGroup.js";
import { groupAnchor, isSameVendor, loadGroupVariants } from "../services/packageVariantService.js";
import { getPackageBasePrice } from "../utils/packagePrice.js";
import { suggestLocationsWithFallback } from "../utils/locationSearch.js";
import { buildCancellationSchedule } from "../services/policy/cancellationScheduleService.js";
import { computeQuoteForLines } from "../services/cartPricingService.js";
import { pickPackagesByEventType } from "../utils/eventTypeRanking.js";
import { getLiveEventCategories } from "../utils/liveEventCategoriesCache.js";
import { VISIBLE_VENDOR_FILTER, hiddenVendorKeys, visibleVendorIdClause } from "../utils/customerVisibility.js";

/**
 * PDP service-fee preview for one package on one date. Priced by the SAME
 * function as the cart quote, as a one-line cart: `extras` is the add-ons
 * the customer has picked, because the fee depends on the line total.
 * `fee` is the Eventory Service Fee incl. GST, `displayPrice` the
 * total the cart will show.
 */
async function serviceFeePreview(pkg, date, extras = 0) {
  if (!date) return { configured: false, fee: null, reason: "Pick an event date to see the service fee" };
  const quote = await computeQuoteForLines([
    {
      lineId: "preview",
      packageId: pkg._id,
      vendorId: pkg.vendorId?.id,
      quantity: 1,
      selectedAddOns: extras > 0 ? [{ price: extras, quantity: 1 }] : [],
      eventDetails: { date },
    },
  ]);
  const line = quote?.lines[0];
  if (!line?.convenienceFeeConfigured) return { configured: false, fee: null, reason: "Service fee unavailable for this date" };
  return {
    configured: true,
    fee: line.convenienceFee,
    taxableFee: line.serviceFeeTaxable,
    gstOnFee: line.serviceFeeGst,
    displayPrice: quote.grandTotal,
    tokenAmount: quote.tokenAmountTotal,
    bookingMode: line.bookingMode,
    // Commercial checks never block a customer; kept for clients that read it.
    bookable: true,
    reason: null,
  };
}

/**
 * Public (no-auth), read-only discovery endpoints for the customer side:
 * browse/search Live packages and active vendors. Pure projections over the
 * existing vendor-authored Package/Vendor models — no writes, no new models,
 * no changes to vendor-side controllers/routes.
 *
 * Per the Vendor Page PRD (see info.txt PART 3): customers never see a
 * vendor's direct contact info or verification/KYC internals, so every
 * response here is built from an explicit field whitelist (PUBLIC_VENDOR_FIELDS,
 * src/utils/publicFields.js) rather than projecting the full document —
 * that's enforced here, not left to callers.
 */

/**
 * REAL BUG FOUND during end-to-end testing (2026-08-13, testsuite.pdf): every
 * one of the (then) 8 Live packages in the DB has a Package.vendorId that
 * does NOT hold the Vendor's Mongo _id (what the schema declares/expects —
 * `type: ObjectId, ref: "Vendor"`) but instead holds the Vendor's own
 * separate business-facing `id` string (e.g. "VEN20260511163553528") — a
 * seed-data mismatch, not something introduced here. The practical effect:
 * `.populate("vendorId")` silently leaves vendorId undefined (browsePackages
 * — no crash, just missing vendor info), but `.populate("vendorId").lean()`
 * THROWS a CastError trying to cast that string to an ObjectId (getPackageDetail
 * — a hard 500 on every single Live package's PDP, found via a real curl
 * against the live server, not just reasoning about the code).
 *
 * Fixed here by never relying on populate/$lookup's implicit ObjectId cast
 * for this field: resolve the vendor manually, trying the real relation
 * (Vendor._id) first and falling back to Vendor.id (the string the actual
 * data uses) — this SALVAGES full vendor info instead of merely avoiding
 * the crash, since these business-id strings do correctly resolve to a real
 * Vendor document once looked up on the right field. Moved into
 * src/utils/resolveVendor.js so Wishlist/Compare/Cart/Booking (which hit
 * the exact same crash — see testsuite.pdf) can share one implementation.
 */

/**
 * Backfills a package's own step3_policiesAndCharges.packagePricing.price
 * in-place with getPackageBasePrice — see that util's own comment for why
 * (packagePricing.price is never set for Decorator packages, whose vendor-
 * side flow has no input for it at all — the real base price is the sum of
 * step2_productsAndPricing.setups[].price instead). Run on every package
 * object returned by this controller's read endpoints so the frontend's
 * existing price-reading code (which reads exactly this path — e.g.
 * getPackageDetail.ts's priceOf()) picks up the real base price with no
 * frontend change needed, rather than every caller re-deriving it.
 *
 * DELIBERATELY base price only, NOT getEffectivePackagePrice (base +
 * teamAndEquipment combined) — REAL BUG FIXED 2026-09-09, found via a
 * customer-reported PDP-vs-cart price mismatch: PackageDetailPage.tsx
 * already adds teamAndEquipmentCharge on top of priceOf(pkg) ITSELF
 * (packageTotal = selectedVariant.price + teamAndEquipmentCharge +
 * addonsTotal, its own explicit code comment: "Team & equipment is a real,
 * separate flat charge on top of the package's base price"). Backfilling
 * this field with the COMBINED total would double-count teamAndEquipment on
 * every PDP/browse/popular/group-variants read — confirmed this was
 * happening (with the two numbers coincidentally equal on the one package
 * that surfaced the report, masking it). Cart/checkout/wishlist/booking/
 * enquiry/compare are the opposite case — no separate frontend addition
 * exists there, so those call sites correctly use the COMBINED
 * getEffectivePackagePrice instead; see that util's own comment for the
 * full split.
 *
 * Mutates a lean object in place; safe since these are throwaway response
 * objects, never re-saved.
 */
/**
 * Adds `variantCount` (how many Live, customer-visible packages share this
 * package's packageGroupId — the tiers shown as "N variants" on package cards)
 * to each package, in one query. packageGroupId is a String in the schema but
 * a legacy raw ObjectId in real data (see utils/packageGroupFilter.js), so
 * both forms are matched and grouped by their string value.
 */
async function attachVariantCounts(packages) {
  const groupIds = [...new Set(packages.map((pkg) => (pkg.packageGroupId ? String(pkg.packageGroupId) : null)).filter(Boolean))];
  if (groupIds.length === 0) return;
  const matchValues = [
    ...groupIds,
    ...groupIds.filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(id)),
  ];
  const rows = await Package.aggregate([
    { $match: { packageGroupId: { $in: matchValues }, packageStatus: "Live", ...(await visibleVendorIdClause()) } },
    { $group: { _id: { $toString: "$packageGroupId" }, count: { $sum: 1 } } },
  ]);
  const counts = new Map(rows.map((row) => [row._id, row.count]));
  packages.forEach((pkg) => {
    pkg.variantCount = pkg.packageGroupId ? counts.get(String(pkg.packageGroupId)) ?? 1 : 1;
  });
}

function normalizePackagePricing(pkg) {
  if (!pkg?.step3_policiesAndCharges) return pkg;
  if (!pkg.step3_policiesAndCharges.packagePricing) pkg.step3_policiesAndCharges.packagePricing = {};
  pkg.step3_policiesAndCharges.packagePricing.price = getPackageBasePrice(pkg);
  return pkg;
}

// ---- Package keyword search helpers --------------------------------------
const SEARCH_STOP_WORDS = new Set(["a", "an", "and", "at", "for", "in", "of", "on", "the", "to", "with"]);
// Words every decor-style package contains. Dropped from a multi-word search
// ("car decoration" -> "car") so they can't narrow the results to the few
// packages that happen to spell the whole phrase; kept if they are the only word.
const SEARCH_GENERIC_WORDS = new Set([
  "decoration", "decorations", "decor", "decorating", "decorator", "decorators",
  "setup", "setups", "package", "packages", "service", "services", "idea", "ideas",
]);
const MAX_SEARCH_TOKENS = 5;

function parseSearchTokens(q) {
  const words = String(q ?? "")
    .slice(0, 60)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !SEARCH_STOP_WORDS.has(w));
  const unique = [...new Set(words)];
  const specific = unique.filter((w) => !SEARCH_GENERIC_WORDS.has(w));
  const chosen = (specific.length ? specific : unique).slice(0, MAX_SEARCH_TOKENS);
  // Plain plural -> singular so "balloons" also finds "balloon" (pattern below allows the s back).
  return chosen.map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

// Short words match as whole words only ("car" must not hit "carpet" or "card");
// longer words match from the start of a word so partial typing still works.
function tokenPattern(token) {
  const safe = escapeRegex(token);
  return token.length <= 3 ? `\\b${safe}(?:s|es)?\\b` : `\\b${safe}`;
}

// Vendor business-name lookups, cached briefly so rapid repeat searches
// (typing, paging, the page's retries) don't each scan the vendors collection.
const vendorTokenCache = new Map();
const VENDOR_TOKEN_TTL_MS = 60_000;

async function findVendorIdsByTokens(tokens) {
  const now = Date.now();
  const result = new Map();
  const missing = [];
  for (const token of tokens) {
    const hit = vendorTokenCache.get(token);
    if (hit && hit.expires > now) result.set(token, hit.ids);
    else missing.push(token);
  }
  if (missing.length) {
    const vendors = await Vendor.find({
      $or: missing.map((token) => ({ businessName: { $regex: tokenPattern(token), $options: "i" } })),
    })
      .select("_id id businessName")
      .limit(200)
      .lean();
    for (const token of missing) {
      const rx = new RegExp(tokenPattern(token), "i");
      // Package.vendorId is stored as either Vendor._id or the business id string.
      const ids = vendors.filter((v) => rx.test(v.businessName ?? "")).flatMap((v) => [v._id, v.id]).filter(Boolean);
      result.set(token, ids);
      if (vendorTokenCache.size > 500) vendorTokenCache.clear();
      vendorTokenCache.set(token, { ids, expires: now + VENDOR_TOKEN_TTL_MS });
    }
  }
  return result;
}


/**
 * @desc Browse/search Live packages by event category, vendor type, city,
 * guest count, date availability, and price range.
 */
export const browsePackages = async (req, res) => {
  try {
    const { q, eventCategory, vendorType, vendorId, city, guests, date, minPrice, maxPrice, sort, page, limit } =
      req.query;

    // Hidden vendors' packages never list (utils/customerVisibility.js). In
    // $and because the vendorId / city filters below overwrite query.vendorId.
    const query = { packageStatus: "Live", $and: [await visibleVendorIdClause()] };

    // Free-text search — added 2026-08-29 for the landing-page search box
    // (frontend's /vendors?q= param already existed and was wired up, but
    // only ever did a client-side substring match over whatever single page
    // of results was already loaded; this makes it a real, server-side,
    // all-results match). Matches a typed keyword against the package name,
    // its event categories, OR its vendor's business name — the same three
    // things a customer would plausibly type ("birthday", "sangeet",
    // "Rohan Caterers"). This is a regex match, not a Mongo text index — same
    // "plain regex over a whitelisted, escaped string" approach every other
    // filter in this controller already uses (city/eventCategory/vendorType
    // below), not a new pattern. Deliberately NOT anchored (unlike
    // eventCategory's `^...$` exact match) since this is meant to match
    // substrings/partial words, not a value picked from a dropdown.
    // Keyword search — every meaningful word the customer typed must be found
    // in one of the package's identifying fields: name, event types, setup
    // names/themes/structures, item names/types, add-on names, or the vendor's
    // business name. "car decoration" and "car" therefore both find car
    // packages: generic words like "decoration" are dropped (see
    // parseSearchTokens) rather than demanded as an exact phrase.
    // Free-text prose (the "included"/about list and setup/item descriptions)
    // is deliberately NOT searched: vendors reuse boilerplate such as "…the
    // ambiance of the room", so a search for "room" pulled in car-boot decor.
    const searchTokens = parseSearchTokens(q);
    if (searchTokens.length) {
      const vendorIdsByToken = await findVendorIdsByTokens(searchTokens);
      for (const token of searchTokens) {
        const rx = { $regex: tokenPattern(token), $options: "i" };
        const vendorIds = vendorIdsByToken.get(token) ?? [];
        query.$and.push({
          $or: [
            { "step1_eventAndCrew.packageName": rx },
            { "step1_eventAndCrew.eventCategories": { $elemMatch: rx } },
            ...(vendorIds.length ? [{ vendorId: { $in: vendorIds } }] : []),
            // Setups/items/add-ons cover Decorator packages. A vendor type
            // whose schema lacks a field just never matches on it.
            { "step2_productsAndPricing.setups.name": rx },
            { "step2_productsAndPricing.setups.decoratingWhat": rx },
            { "step2_productsAndPricing.setups.partOfSetup": rx },
            { "step2_productsAndPricing.setups.themes": { $elemMatch: rx } },
            { "step2_productsAndPricing.setups.structures": { $elemMatch: rx } },
            { "step2_productsAndPricing.setups.structuresIncluded": { $elemMatch: rx } },
            { "step2_productsAndPricing.setups.items.name": rx },
            { "step2_productsAndPricing.setups.items.itemType": rx },
            { "step2_productsAndPricing.setups.items.subCategory": rx },
            { "step2_productsAndPricing.addOns.name": rx },
            { "step2_productsAndPricing.addOns.category": rx },
            { "step2_productsAndPricing.addOns.subCategory": rx },
          ],
        });
      }
    }

    if (vendorType) query.vendorType = vendorType;

    // Every package belonging to one vendor — the vendor profile page's
    // "Event Packages" section. Matched against BOTH forms because
    // Package.vendorId is inconsistently stored (real Vendor._id on newer
    // documents, the business-facing "VEN..." id string on seeded ones);
    // see resolveVendor.js. Resolved to the vendor first so either form of
    // the incoming :vendorId finds packages saved under the other.
    if (vendorId) {
      const vendor = await Vendor.findOne(
        mongoose.Types.ObjectId.isValid(vendorId)
          ? { $or: [{ _id: vendorId }, { id: vendorId }] }
          : { id: vendorId }
      )
        .select("_id id")
        .lean();

      // An unknown vendor must match nothing rather than silently widening
      // to every package on the platform.
      query.vendorId = vendor ? { $in: [vendor._id, vendor.id].filter(Boolean) } : "__no_such_vendor__";
    }

    // Comma-separated = OR across several categories (the sidebar's
    // multi-select checkboxes) — a single value still works exactly as
    // before. Real bug fixed 2026-10-14: the frontend used to apply a
    // multi-select event-type filter entirely client-side, against
    // whichever single page of "newest"/default results happened to already
    // be loaded — a real, Live package tagged with the picked category
    // could easily not be on that page, showing "no packages found" for a
    // category that was never actually empty. Matching server-side means
    // every selectable category (itself only ever offered because at least
    // one Live package has it — see liveEventCategoriesCache.js) reliably
    // finds its real packages regardless of pagination/sort.
    if (eventCategory) {
      const categories = String(eventCategory)
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      if (categories.length) {
        const pattern = categories.map((c) => `^${escapeRegex(c)}$`).join("|");
        query["step1_eventAndCrew.eventCategories"] = { $elemMatch: { $regex: pattern, $options: "i" } };
      }
    }

    if (guests) {
      query["step1_eventAndCrew.capacity.minGuests"] = { $lte: guests };
      query["step1_eventAndCrew.capacity.maxGuests"] = { $gte: guests };
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      query["step3_policiesAndCharges.packagePricing.price"] = {
        ...(minPrice !== undefined ? { $gte: minPrice } : {}),
        ...(maxPrice !== undefined ? { $lte: maxPrice } : {}),
      };
    }

    if (date) {
      const { start, end } = utcDayRange(date);
      // Exclude packages explicitly Blocked/Booked on the requested day. A
      // package with no calendar entry for that day is treated as available
      // (best-effort — the vendor's calendar isn't guaranteed exhaustive).
      query.availabilityCalendar = {
        $not: {
          $elemMatch: { date: { $gte: start, $lt: end }, status: { $in: ["Blocked", "Booked"] } },
        },
      };
    }

    // City lives on Vendor, not Package — resolve matching vendors first,
    // then scope the package query to their ids. Both Vendor._id and
    // Vendor.id, since Package.vendorId is stored as either (see `q` above).
    if (city) {
      const vendors = await Vendor.find({
        $or: [
          { city: { $regex: `^${escapeRegex(city)}$`, $options: "i" } },
          ...serviceAreaRegexClauses({ $regex: escapeRegex(city), $options: "i" }),
        ],
      }).select("_id id");
      query.vendorId = { $in: vendors.flatMap((v) => [v._id, v.id]).filter(Boolean) };
    }

    // step2_productsAndPricing.included — added 2026-09-04, frontend-reported
    // gap: the listing page's highlight-chip pills ("Bridal Makeup", "Fashion
    // Photography", ...) were never rendering because this whole endpoint
    // excluded all of step2_productsAndPricing, so the frontend never
    // received anything to build them from. `included` IS the real,
    // vendor-authored field for this — every vendor-type's step2 schema has
    // it ("PART OF THIS PACKAGE" in the vendor's own package-creation form) —
    // but confirmed against real prod data before shipping this: for
    // Decorator/Caterer/PAV/DJArtist, vendors typically enter ONE long
    // paragraph (sometimes 200+ characters, embedded newlines, numbered
    // lists) rather than short bulleted tags, whereas MakeupArtist entries
    // tend to genuinely be short ("Makeup", "Hair drapping", "Manicure").
    // Not a reason to withhold the field — it's real data and the fix
    // unblocks the frontend either way — but the frontend needs to defend
    // against long/single-entry values, not assume every package has 3-6
    // short tags like the reference mock. Same field also added to
    // getPopularPackages below, for the landing page's carousel cards.
    const PACKAGE_FIELDS =
      "vendorId vendorType variantType packageGroupId packageStatus " +
      "step1_eventAndCrew.packageName step1_eventAndCrew.eventCategories " +
      "step1_eventAndCrew.capacity step1_eventAndCrew.duration " +
      "step2_productsAndPricing.included step2_productsAndPricing.setups " +
      "step3_policiesAndCharges.packagePricing step3_policiesAndCharges.teamAndEquipment " +
      "step3_policiesAndCharges.overallPriceOfPackage " +
      "step3_policiesAndCharges.gstInclusive step3_policiesAndCharges.gstRatePercent " +
      "step3_policiesAndCharges.guestTiers step4_sampleMedia.media createdAt " +
      // Token/advance settings, for the help panel card's "₹X to book".
      "bookingSettings.paymentType bookingSettings.token";

    let packages;
    const total = await Package.countDocuments(query);

    if (sort === "rating") {
      // Sorting by the OWNING VENDOR's rating can't be done with a plain
      // .find().sort() — that only sorts on the Package document's own
      // fields, and rating lives on Vendor. $lookup + $sort in one
      // aggregation is the only way to order by a joined field.
      // _rawVendorId preserves the pre-$lookup value (see
      // resolveVendorForPackage's comment) so the fallback pass below can
      // still resolve a vendor for a Package whose vendorId is stored as
      // Vendor.id rather than Vendor._id, which $lookup's exact-field-match
      // silently returns nothing for (not a crash, just empty).
      packages = await Package.aggregate([
        { $match: query },
        { $addFields: { _rawVendorId: "$vendorId" } },
        { $lookup: { from: "vendors", localField: "vendorId", foreignField: "_id", as: "vendorId" } },
        { $unwind: { path: "$vendorId", preserveNullAndEmptyArrays: true } },
        { $sort: { "vendorId.rating": -1, "vendorId.reviewsCount": -1, createdAt: -1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $project: { ...projectionFromFieldList(PACKAGE_FIELDS, PUBLIC_VENDOR_FIELDS), _rawVendorId: 1 } },
      ]);
    } else {
      const sortMap = {
        newest: { createdAt: -1 },
        price_asc: { "step3_policiesAndCharges.packagePricing.price": 1 },
        price_desc: { "step3_policiesAndCharges.packagePricing.price": -1 },
      };
      // NOT using .populate() here — see resolveVendorForPackage's comment:
      // populate silently drops vendorId to undefined whenever it's stored
      // as Vendor.id rather than Vendor._id, which is true of every
      // currently-seeded Live package. Fetch raw + resolve manually instead
      // so vendor info is never silently missing when it's actually
      // resolvable.
      packages = await Package.find(query)
        .select(PACKAGE_FIELDS)
        .sort(sortMap[sort] || sortMap.newest)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();
    }

    // Fallback vendor resolution — covers both paths above: the "rating"
    // aggregate's $lookup miss (vendorId still an empty object after
    // $unwind) and the plain find()'s un-populated raw vendorId.
    await Promise.all(
      packages.map(async (pkg) => {
        // Sniffed via `.id`, not `.businessName` — see resolveVendorForPackage's
        // own comment (2026-09-14): businessName no longer reaches this object.
        const alreadyResolved = pkg.vendorId && typeof pkg.vendorId === "object" && pkg.vendorId.id;
        if (alreadyResolved) return;
        const raw = pkg._rawVendorId ?? pkg.vendorId;
        pkg.vendorId = await resolveVendorForPackage(raw);
        delete pkg._rawVendorId;
      })
    );

    packages.forEach(normalizePackagePricing);
    // With an event date, every card shows the price for THAT date (weekend /
    // custom-date / date-range pricing) — same preview the PDP uses.
    if (date) {
      packages.forEach((pkg) => {
        const preview = computePricingPreview(pkg, { date });
        if (preview.subtotal != null) pkg.dateBasePrice = preview.subtotal;
      });
    }
    await attachVariantCounts(packages);

    return res.status(200).json({
      status: "SUCCESS",
      count: packages.length,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      packages,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to browse packages", error: error.message });
  }
};

// Bookings that never actually happened don't signal real customer demand —
// excluded from the popularity count below. Deliberately NOT reusing
// Booking.js's own exported TERMINAL_STATUSES (["Declined","Cancelled",
// "Completed"]): a Completed booking is exactly the kind of real, finished
// purchase that SHOULD count toward "often booked", so only the two
// statuses that mean "this booking never went through" are excluded here.
const EXCLUDED_FROM_POPULARITY_COUNT = ["Declined", "Cancelled"];

// The fields a package card needs.
const CARD_PACKAGE_FIELDS =
  "vendorId vendorType variantType packageGroupId packageStatus " +
  "step1_eventAndCrew.packageName step1_eventAndCrew.eventCategories " +
  "step1_eventAndCrew.capacity step1_eventAndCrew.duration " +
  "step2_productsAndPricing.included step2_productsAndPricing.setups " +
  "step3_policiesAndCharges.packagePricing step3_policiesAndCharges.teamAndEquipment " +
  "step3_policiesAndCharges.overallPriceOfPackage " +
  "step3_policiesAndCharges.gstInclusive step3_policiesAndCharges.gstRatePercent " +
  "step3_policiesAndCharges.guestTiers step4_sampleMedia.media createdAt";

/**
 * @desc Landing page's "Packages Often Booked by our Customers" carousel —
 * previously fully static/hardcoded on the frontend (no backend logic
 * existed for this at all). Ranks Live packages by real booking volume:
 * counts actual Booking documents per packageId (excluding ones that never
 * really happened — see EXCLUDED_FROM_POPULARITY_COUNT above), highest
 * count first, then re-fetches those packageIds as full Package documents
 * so the response is the SAME shape browsePackages already returns (same
 * PACKAGE_FIELDS projection + PUBLIC_VENDOR_FIELDS-whitelisted, resolved
 * vendor) — deliberately, so the frontend can reuse its existing
 * mapPackageToVendor/ProductCard mapping as-is, no new shape to learn.
 *
 * FALLBACK (same reasoning as getPdpReviewsSection's usingVendorFallback,
 * applied here for the same underlying reason — real signal may not exist
 * yet): if fewer than `limit` packages have any qualifying booking at all
 * (there are currently very few real bookings in the dev DB, and a
 * brand-new package has never been booked by definition), the remainder is
 * filled with the newest Live packages instead, so the carousel is never
 * emptier than `limit` just because "often booked" data hasn't accumulated
 * yet. `usingFallback: true` on the response tells the frontend when this
 * happened, in case it wants to visually distinguish "real popularity" from
 * "filler" — using it is optional, the endpoint works fine either way.
 */
export const getPopularPackages = async (req, res) => {
  try {
    const { limit } = req.query;

    const ranked = await Booking.aggregate([
      { $match: { status: { $nin: EXCLUDED_FROM_POPULARITY_COUNT } } },
      { $group: { _id: "$packageId", bookingCount: { $sum: 1 } } },
      { $sort: { bookingCount: -1 } },
      // Overfetch — some of the top-booked packageIds may no longer be Live
      // (paused/deleted since being booked), filtered out below once
      // resolved against the real Package collection.
      { $limit: Math.max(limit * 3, 30) },
    ]);

    // Imported/offline bookings carry a non-ObjectId packageId (e.g.
    // "OFFLINE_IMPORT") — casting that in Package.find({_id:{$in}}) threw and
    // 500'd the whole feed, so only real ObjectIds are looked up.
    const rankedIds = ranked.map((r) => r._id).filter((id) => mongoose.Types.ObjectId.isValid(id));
    const visibleVendor = await visibleVendorIdClause();
    const rankedPackages = rankedIds.length
      ? await Package.find({ _id: { $in: rankedIds }, packageStatus: "Live", ...visibleVendor })
          .select(CARD_PACKAGE_FIELDS)
          .lean()
      : [];

    // Package.find({$in:...}) does not preserve `rankedIds`' order — restore
    // the real booking-count ranking (highest first) before trimming to
    // `limit`. Tied on bookingCount -> newer package first (same
    // "highest-first, then most-recent" tiebreak convention already used
    // elsewhere, e.g. computeReviewAggregate's rating desc/createdAt desc)
    // rather than leaving ties to Mongo's unspecified group order.
    const countByPackageId = new Map(ranked.map((r) => [String(r._id), r.bookingCount]));
    rankedPackages.sort((a, b) => {
      const byCount = (countByPackageId.get(String(b._id)) || 0) - (countByPackageId.get(String(a._id)) || 0);
      if (byCount !== 0) return byCount;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    let packages = rankedPackages.slice(0, limit);
    let usingFallback = false;

    if (packages.length < limit) {
      usingFallback = true;
      const usedIds = new Set(packages.map((p) => String(p._id)));
      const fillerPackages = await Package.find({
        packageStatus: "Live",
        _id: { $nin: [...usedIds] },
        ...visibleVendor,
      })
        .select(CARD_PACKAGE_FIELDS)
        .sort({ createdAt: -1 })
        .limit(limit - packages.length)
        .lean();
      packages = [...packages, ...fillerPackages];
    }

    await Promise.all(
      packages.map(async (pkg) => {
        pkg.vendorId = await resolveVendorForPackage(pkg.vendorId);
      })
    );
    packages.forEach(normalizePackagePricing);
    await attachVariantCounts(packages);

    return res.status(200).json({ status: "SUCCESS", count: packages.length, usingFallback, packages });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch popular packages", error: error.message });
  }
};

// Light per-variant summary carried on the PDP response, so the variant
// picker is built from the same request as the page itself.
const VARIANT_SUMMARY_FIELDS =
  "vendorId vendorType variantType packageGroupId packageStatus createdAt " +
  "step2_productsAndPricing.included step2_productsAndPricing.notIncluded " +
  // setups: Decorator prices are derived from them (getPackageBasePrice).
  "step2_productsAndPricing.setups " +
  "step3_policiesAndCharges.packagePricing step3_policiesAndCharges.teamAndEquipment " +
  "step3_policiesAndCharges.overallPriceOfPackage step3_policiesAndCharges.guestTiers " +
  "step4_sampleMedia.media";

const toVariantSummary = (variant) => {
  normalizePackagePricing(variant);
  const pricing = variant.step3_policiesAndCharges?.packagePricing || {};
  return {
    _id: variant._id,
    packageGroupId: normalizeGroupId(variant.packageGroupId),
    variantType: variant.variantType ?? null,
    price: pricing.price ?? null,
    originalPrice: pricing.originalPrice ?? null,
    billingUnit: pricing.billingUnit ?? null,
    included: variant.step2_productsAndPricing?.included ?? [],
    notIncluded: variant.step2_productsAndPricing?.notIncluded ?? [],
    image: variant.step4_sampleMedia?.media?.find((m) => m?.url && m.type !== "video")?.url ?? null,
  };
};

/**
 * @desc Landing carousel: two Live packages for the most-booked event type,
 * two for the second most-booked, and so on (see utils/eventTypeRanking.js).
 * Same package/vendor shape as getPopularPackages.
 */
export const getPackagesByTopEventTypes = async (req, res) => {
  try {
    const { limit, perType } = req.query;

    const [bookingRows, livePackages] = await Promise.all([
      Booking.aggregate([
        { $match: { status: { $nin: EXCLUDED_FROM_POPULARITY_COUNT } } },
        { $group: { _id: { packageId: "$packageId", eventType: "$eventType" }, count: { $sum: 1 } } },
      ]),
      Package.find({ packageStatus: "Live", ...(await visibleVendorIdClause()) })
        .select("packageGroupId step1_eventAndCrew.eventCategories createdAt")
        .lean(),
    ]);

    const ids = pickPackagesByEventType({
      bookings: bookingRows.map((row) => ({ ...row._id, count: row.count })),
      packages: livePackages,
      limit,
      perType,
    });

    const found = await Package.find({ _id: { $in: ids } }).select(CARD_PACKAGE_FIELDS).lean();
    const byId = new Map(found.map((pkg) => [String(pkg._id), pkg]));
    const packages = ids.map((id) => byId.get(id)).filter(Boolean);

    await Promise.all(
      packages.map(async (pkg) => {
        pkg.vendorId = await resolveVendorForPackage(pkg.vendorId);
      })
    );
    packages.forEach(normalizePackagePricing);
    await attachVariantCounts(packages);

    return res.status(200).json({ status: "SUCCESS", count: packages.length, packages });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch packages by event type", error: error.message });
  }
};

/**
 * @desc PDP (package detail): the full Live package (event/crew details,
 * products & pricing incl. add-ons, policies, media) plus three computed
 * sections layered on top — availability, a price preview, and reviews.
 * Public, no auth. 404s (rather than showing Draft/Under Review internals)
 * if the package doesn't exist or isn't Live.
 */
export const getPackageDetail = async (req, res) => {
  try {
    const { packageId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(packageId)) {
      return res.status(400).json({ status: "FAILED", message: "Invalid packageId" });
    }

    // NOT using .populate() — see resolveVendorForPackage's comment: with
    // .lean(), populate() actually THROWS (a 500) when vendorId is stored
    // as Vendor.id rather than Vendor._id, which real-world testing found
    // is true of every currently-seeded Live package. Fetch raw + resolve
    // manually instead.
    const pkg = await Package.findOne({ _id: packageId, packageStatus: "Live", ...(await visibleVendorIdClause()) })
      .select("-__v")
      .lean();

    if (!pkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found or not currently available" });
    }

    // Every Live sibling of the requested variant, same vendor only. Loaded
    // BEFORE vendorId is replaced with the resolved vendor object below. The
    // requested document is always the selected variant — never a default.
    const { variants: siblingVariants } = await loadGroupVariants(pkg, {
      extraFilter: { packageStatus: "Live", ...(await visibleVendorIdClause()) },
      select: VARIANT_SUMMARY_FIELDS,
    });

    // gstNumber added to the usual public projection ONLY to gate GST
    // below — stripped back off before this vendor object reaches the
    // response (publicFields.js deliberately excludes it from every
    // customer-facing read; the response still needs to be governed by
    // that same whitelist, not just carry an extra field).
    pkg.vendorId = await resolveVendorForPackage(pkg.vendorId, `${PUBLIC_VENDOR_FIELDS} gstNumber`);
    const vendorHasGst = Boolean(pkg.vendorId?.gstNumber);
    if (pkg.vendorId) delete pkg.vendorId.gstNumber;

    // PM-reported 2026-10-15: a vendor can set gstRatePercent/gstInclusive
    // on a package without ever having registered a real GSTIN (Vendor.
    // gstNumber) — nothing vendor-side enforces the two together, and GST
    // was showing/charging on the PDP, cart and checkout for vendors who
    // never actually registered one. Neutralized directly on the raw
    // package object HERE, not just in computePricingPreview below —
    // getPackageDetail.ts (frontend) reads step3_policiesAndCharges.
    // gstRatePercent/gstInclusive straight off this same `package` field in
    // the response for its own PDP price estimate, independently of
    // pricingPreview, so gating pricingPreview alone wouldn't have reached
    // that code path.
    if (!vendorHasGst && pkg.step3_policiesAndCharges) {
      pkg.step3_policiesAndCharges.gstInclusive = false;
      pkg.step3_policiesAndCharges.gstRatePercent = null;
    }
    normalizePackagePricing(pkg);

    const { date, guests, time, extras } = req.query;
    const [availability, pricingPreview, reviews] = await Promise.all([
      computeAvailability(pkg, { date, guests, time }),
      Promise.resolve(computePricingPreview(pkg, { date, guests })),
      getPdpReviewsSection(pkg),
    ]);
    // Eventory Service Fee for this package on the chosen date in its default
    // booking mode, priced by the same function as the cart quote (needs
    // `?date=`). Customer-safe fields only — no commission, category, PCI or
    // B2B economics leave the server.
    pricingPreview.convenienceFee = await serviceFeePreview(pkg, date, extras);

    // Real "Events done" for the PDP's vendor card: this vendor's bookings that
    // actually reached Completed. Bookings reference the vendor by its public
    // "VEN..." id (resolveVendorRefId) but older ones may hold the Mongo _id,
    // so both forms are matched.
    const vendorRefs = [pkg.vendorId?.id, pkg.vendorId?._id && String(pkg.vendorId._id)].filter(Boolean);
    const eventsCompleted = vendorRefs.length
      ? await Booking.countDocuments({ vendorId: { $in: vendorRefs }, status: "Completed" })
      : 0;

    return res.status(200).json({
      status: "SUCCESS",
      // `package` IS the selected variant (the document the customer opened).
      package: pkg,
      packageGroupId: normalizeGroupId(pkg.packageGroupId) ?? String(pkg._id),
      selectedVariantId: pkg._id,
      variants: siblingVariants.map(toVariantSummary),
      availability,
      pricingPreview,
      reviews,
      vendorStats: { eventsCompleted },
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch package detail", error: error.message });
  }
};

/**
 * @desc Bookable time slots for one package on one date — feeds the PDP's
 * "Event timing" picker after the customer picks a date. Public, Live
 * packages only. See computeSlotsForDate (src/utils/packageAvailability.js)
 * for what the vendor side stores and how each slot's `available` is decided.
 */
export const getPackageSlots = async (req, res) => {
  try {
    const { packageId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(packageId)) {
      return res.status(400).json({ status: "FAILED", message: "Invalid packageId" });
    }
    const pkg = await Package.findOne({ _id: packageId, packageStatus: "Live", ...(await visibleVendorIdClause()) })
      .select(
        "vendorId vendorType availabilitySettings availabilityCalendar bookingCapacity " +
          "step2_productsAndPricing.setups.price step3_policiesAndCharges.packagePricing " +
          "step3_policiesAndCharges.teamAndEquipment step3_policiesAndCharges.overallPriceOfPackage"
      )
      .lean();
    if (!pkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found or not currently available" });
    }
    const slots = await computeSlotsForDate(pkg, req.query.date);
    return res.status(200).json({ status: "SUCCESS", packageId, ...slots });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch slots", error: error.message });
  }
};

function pincodeFromQuery(query) {
  return query.pincode || extractPincode(query.location);
}

/**
 * @desc Platform-level serviceability for a location: is this pincode inside
 * the Delhi NCR area Eventory operates in? No package/vendor involved — for
 * the location-detect step before/independent of any PDP. Public.
 */
export const getLocationServiceability = async (req, res) => {
  try {
    const pincode = pincodeFromQuery(req.query);
    if (!pincode) {
      return res.status(400).json({ status: "FAILED", message: "A 6-digit pincode is required (send pincode, or a location string containing one)" });
    }
    const info = lookupPincode(pincode);
    return res.status(200).json({
      status: "SUCCESS",
      pincode,
      serviceable: Boolean(info),
      reason: info ? null : "OUTSIDE_SERVICE_REGION",
      location: info ? { pincode: info.pincode, city: info.city, district: info.district, state: info.state, areas: info.areas } : null,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to check serviceability", error: error.message });
  }
};

/**
 * @desc PDP: is THIS package's vendor available at the customer's location,
 * and if not, where do they serve. See src/utils/serviceability.js for the
 * two-layer rule (platform region, then the vendor's own service areas).
 * Public, Live packages only. Always returns the vendor's service areas so
 * the UI can show "available in: ..." on a miss.
 */
export const getPackageServiceability = async (req, res) => {
  try {
    const { packageId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(packageId)) {
      return res.status(400).json({ status: "FAILED", message: "Invalid packageId" });
    }
    const pincode = pincodeFromQuery(req.query);
    if (!pincode) {
      return res.status(400).json({ status: "FAILED", message: "A 6-digit pincode is required (send pincode, or a location string containing one)" });
    }
    const pkg = await Package.findOne({ _id: packageId, packageStatus: "Live", ...(await visibleVendorIdClause()) })
      .select("vendorId")
      .lean();
    if (!pkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found or not currently available" });
    }
    const vendor = await resolveVendorForPackage(pkg.vendorId);
    const areas = vendor?.serviceAreas || [];
    const result = checkServiceability(pincode, areas);
    return res.status(200).json({
      status: "SUCCESS",
      packageId,
      pincode,
      ...result,
      vendorAreasDeclared: areas.length > 0,
      vendorServiceAreas: describeVendorAreas(areas),
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to check serviceability", error: error.message });
  }
};

// computeAvailability moved to src/utils/packageAvailability.js (Phase 3
// Step 13) so Cart's revalidation can reuse the exact same logic instead of
// a second, potentially-drifting copy — imported at the top of this file.

// Preview only — NOT the authoritative price. Phase 3/4 (cart/checkout
// pricing engine, already scoped in info.txt) recomputes server-side before
// any charge; this exists so the PDP can show a realistic estimate for the
// guest count/date the customer is looking at.
function computePricingPreview(pkg, { date, guests }) {
  const pricing = pkg.step3_policiesAndCharges || {};
  const basePricing = pricing.packagePricing || {};
  let amount = basePricing.price ?? null;
  const billingUnit = basePricing.billingUnit ?? null;

  let guestTierApplied = null;
  if (guests !== undefined && Array.isArray(pricing.guestTiers) && pricing.guestTiers.length) {
    const sorted = [...pricing.guestTiers].sort((a, b) => (a.maxGuests ?? Infinity) - (b.maxGuests ?? Infinity));
    const tier = sorted.find((t) => t.maxGuests == null || guests <= t.maxGuests);
    if (tier && tier.price != null) {
      amount = tier.price;
      guestTierApplied = { maxGuests: tier.maxGuests, price: tier.price };
    }
  }

  let appliedAdjustment = null;
  const unappliedToggles = [];

  if (date && amount != null) {
    const target = new Date(date);

    // Explicit fixed-price override for a date range — shared base-schema
    // field (documented "PAV specific" in the model comment, but present
    // for every vendor type), so it's the highest-precedence signal: it's
    // the one place a vendor sets an actual price, not just a percentage.
    const rangeOverride = (pricing.dateRangeDynamicPricing || []).find(
      (r) => r.fromDate && r.toDate && target >= new Date(r.fromDate) && target <= new Date(r.toDate)
    );

    const dyn = pricing.dynamicPricing || {};

    if (rangeOverride) {
      amount = rangeOverride.price;
      appliedAdjustment = { source: "dateRangeDynamicPricing", price: rangeOverride.price };
    } else if (dyn.customDates?.enabled && dyn.customDates.startDate && dyn.customDates.endDate) {
      const start = new Date(dyn.customDates.startDate);
      const end = new Date(dyn.customDates.endDate);
      if (!isNaN(start) && !isNaN(end) && target >= start && target <= end) {
        if (dyn.customDates.price != null) {
          amount = dyn.customDates.price;
          appliedAdjustment = { source: "customDates", price: dyn.customDates.price };
        } else if (dyn.customDates.percentage != null) {
          amount = round2(amount * (1 + dyn.customDates.percentage / 100));
          appliedAdjustment = { source: "customDates", percentage: dyn.customDates.percentage };
        }
      }
    } else if (dyn.weekends?.enabled && [0, 6].includes(target.getUTCDay())) {
      if (dyn.weekends.price != null) {
        amount = dyn.weekends.price;
        appliedAdjustment = { source: "weekend", price: dyn.weekends.price };
      } else if (dyn.weekends.percentage != null) {
        amount = round2(amount * (1 + dyn.weekends.percentage / 100));
        appliedAdjustment = { source: "weekend", percentage: dyn.weekends.percentage };
      }
    }

    // weddingSeason/festivals toggles exist on the schema but neither one
    // carries a date range to evaluate against (weddingSeason has no
    // start/end fields at all; festivals.details is untyped Mixed) — so
    // there is no reliable way to tell if `date` falls inside either one.
    // Surfaced here rather than guessed at with a hardcoded date range.
    if (dyn.weddingSeason?.enabled) {
      unappliedToggles.push("weddingSeason is enabled on this package but has no date range in the data to evaluate against — not applied.");
    }
    if (dyn.festivals?.enabled) {
      unappliedToggles.push("festivals is enabled on this package but has no structured date range to evaluate against — not applied.");
    }
  }

  const subtotal = amount != null ? round2(amount) : null;
  const gstInclusive = !!pricing.gstInclusive;
  const rawGstRatePercent = pricing.gstRatePercent ?? null;

  // GST rule (explicit, 2026-09-11): shown/added ONLY when the vendor marked
  // the price NOT inclusive of GST and set a real rate. When gstInclusive is
  // true, GST is already baked into the price — not a separate charge, so it
  // must not be shown at all (gstRatePercent/gstAmount both null here, same
  // as "no GST configured"), not just left out of `total`. (The caller —
  // getPackageDetail above — has already zeroed both fields on `pricing`
  // when the vendor has no real GSTIN on file, so there's nothing extra to
  // check here for that case.)
  let gstAmount = null;
  let total = subtotal;
  const gstRatePercent = gstInclusive ? null : rawGstRatePercent;
  if (!gstInclusive && subtotal != null && rawGstRatePercent != null) {
    gstAmount = round2((subtotal * rawGstRatePercent) / 100);
    total = round2(subtotal + gstAmount);
  }

  return {
    basePrice: basePricing.price ?? null,
    billingUnit,
    guestTierApplied,
    appliedAdjustment,
    unappliedToggles,
    subtotal,
    gstInclusive,
    gstRatePercent,
    gstAmount,
    total,
    note: "Preview estimate only — the authoritative price is recomputed server-side at checkout (Phase 3/4), never trusted from this response.",
  };
}

// Package-level reviews embedded in the PDP response (Step 8) — top 10 +
// a simple average, falling back to the vendor's overall rating/
// reviewsCount when this specific package has none yet. Kept deliberately
// lightweight; getPackageReviews (Step 9, below) is the dedicated
// paginated/filterable/sortable "see all reviews" endpoint with the full
// rating-distribution + category breakdown this one doesn't compute.
async function getPdpReviewsSection(pkg) {
  // Review.packageId is a String ref, so this must be the string form:
  // find() would cast an ObjectId against the schema for us, but an
  // aggregate $match is never cast by Mongoose and would silently match
  // nothing (making a package with reviews look like it had none).
  const packageId = String(pkg._id);
  const [items, aggregate] = await Promise.all([
    Review.find({ packageId, status: "Published" })
      .sort({ createdAt: -1 })
      .limit(10)
      .populate({ path: "customerId", select: "name profilePicture" })
      .lean(),
    Review.aggregate([
      { $match: { packageId, status: "Published" } },
      { $group: { _id: null, avgRating: { $avg: "$rating" }, count: { $sum: 1 } } },
    ]),
  ]);

  if (aggregate[0]?.count) {
    return {
      items,
      count: aggregate[0].count,
      averageRating: round2(aggregate[0].avgRating),
      usingVendorFallback: false,
    };
  }

  const vendor = pkg.vendorId; // already populated with PUBLIC_VENDOR_FIELDS
  return {
    items: [],
    count: vendor?.reviewsCount ?? 0,
    averageRating: vendor?.rating ?? null,
    usingVendorFallback: true,
  };
}

// timeWithinSlot/parseTimeToMinutes moved into src/utils/packageAvailability.js
// (only computeAvailability needs them); utcDayRange -> src/utils/dateRange.js;
// round2 -> src/utils/money.js. All imported at the top of this file.

// Shared by getVendorReviews and getPackageReviews below: average rating,
// count, a 1-5 star histogram, and a per-category breakdown computed from
// whatever categoryRatings keys actually appear in the matched reviews (see
// Review.js for why there's no fixed category list to group by instead).
async function computeReviewAggregate(match) {
  const [result] = await Review.aggregate([
    { $match: match },
    {
      $facet: {
        summary: [{ $group: { _id: null, averageRating: { $avg: "$rating" }, count: { $sum: 1 } } }],
        distribution: [{ $group: { _id: "$rating", count: { $sum: 1 } } }],
        categoryBreakdown: [
          { $match: { categoryRatings: { $exists: true } } },
          { $project: { categoryRatings: { $objectToArray: "$categoryRatings" } } },
          { $unwind: "$categoryRatings" },
          { $group: { _id: "$categoryRatings.k", averageRating: { $avg: "$categoryRatings.v" }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ],
      },
    },
  ]);

  const summary = result.summary[0] || { averageRating: null, count: 0 };
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const bucket of result.distribution) distribution[bucket._id] = bucket.count;

  return {
    averageRating: round2(summary.averageRating),
    count: summary.count,
    distribution,
    categoryBreakdown: result.categoryBreakdown.map((c) => ({
      category: c._id,
      averageRating: round2(c.averageRating),
      count: c.count,
    })),
  };
}

/**
 * @desc Sibling variants of one logical package (packageGroupId) — the PDP's
 * "Standard / Premium / Deluxe" variant picker. Added for the 2026-08-17
 * PDP handoff: the frontend was calling the VENDOR-management router's
 * internal GET /api/packages/group/:packageGroupId as a stopgap (their own
 * code comment flagged this — "no /customer counterpart exists ... used
 * here strictly as a stopgap"), which is a real problem, not just a style
 * issue: that route has no packageStatus filter at all, so a customer could
 * see Draft/Under Review/Deleted sibling variants alongside Live ones, and
 * it returns the full raw document with no vendor field whitelist. This
 * endpoint is the proper customer-safe replacement: Live-only, same
 * resolveVendorForPackage handling as every other customer discovery route.
 * Public, no auth — same as every other package read here.
 */
export const getPackageGroupVariants = async (req, res) => {
  try {
    const { packageGroupId } = req.params;
    if (!packageGroupId || !String(packageGroupId).trim()) {
      return res.status(400).json({ status: "FAILED", message: "Invalid packageGroupId" });
    }

    const PACKAGE_FIELDS =
      "vendorId vendorType variantType packageGroupId packageStatus " +
      "step1_eventAndCrew.packageName step1_eventAndCrew.eventCategories " +
      "step1_eventAndCrew.capacity step1_eventAndCrew.duration " +
      "step2_productsAndPricing.setups step3_policiesAndCharges.packagePricing " +
      "step3_policiesAndCharges.teamAndEquipment step3_policiesAndCharges.overallPriceOfPackage " +
      "step3_policiesAndCharges.gstInclusive step3_policiesAndCharges.gstRatePercent " +
      // Per-variant content for the variant cards (item counts, inclusions).
      // Without these every non-Decorator card showed 0 items.
      "step2_productsAndPricing.included step2_productsAndPricing.notIncluded " +
      "step2_productsAndPricing.menus step2_productsAndPricing.spaces " +
      "step2_productsAndPricing.packageItems step2_productsAndPricing.items " +
      "step4_sampleMedia.media createdAt";

    // buildGroupFilter (src/utils/packageGroupFilter.js) — NOT a plain
    // {packageGroupId} match: real Live package data (in both dev and prod,
    // confirmed 2026-09-01) has this field stored as a legacy raw ObjectId
    // even though the schema declares it String, which a plain match
    // silently 0-matches. See that util's own comment for the full story —
    // this endpoint was effectively 404-ing for every real package until
    // this was found and fixed while building the "Most booked" work below.
    const groupFilter = await buildGroupFilter(packageGroupId);
    const livePackages = await Package.find({ $and: [groupFilter, { packageStatus: "Live", ...(await visibleVendorIdClause()) }] })
      .select(PACKAGE_FIELDS)
      .sort({ createdAt: 1, _id: 1 })
      .lean();

    // Every variant of a package belongs to one vendor. The group's founding
    // document defines it; a sibling with another vendor is a data error and
    // is left out rather than shown as part of this vendor's package.
    const anchor = await groupAnchor(groupFilter);
    const packages = [];
    for (const pkg of livePackages) {
      if (!anchor || (await isSameVendor(pkg.vendorId, anchor.vendorId))) packages.push(pkg);
      else console.warn(`[getPackageGroupVariants] ${packageGroupId}: variant ${pkg._id} has a different vendor — excluded`);
    }

    if (packages.length === 0) {
      return res.status(404).json({ status: "FAILED", message: "No Live variants found for this package group" });
    }

    // ?variantId= echoes back which variant the caller opened, once confirmed
    // to be a Live member of this group (null otherwise — never a default).
    const requestedVariantId = req.query.variantId ? String(req.query.variantId) : null;
    const selectedVariantId =
      requestedVariantId && packages.some((p) => String(p._id) === requestedVariantId)
        ? requestedVariantId
        : null;

    await Promise.all(
      packages.map(async (pkg) => {
        pkg.vendorId = await resolveVendorForPackage(pkg.vendorId);
      })
    );
    // normalizePackagePricing — added 2026-09-02, fixing the exact "PDP
    // variant price isn't displaying" report: this is the endpoint the PDP
    // variant cards actually read. See getEffectivePackagePrice's own
    // comment — packagePricing.price is never set for Caterer/Decorator
    // packages at all, which was rendering ₹0/blank here.
    packages.forEach(normalizePackagePricing);

    // "Most booked" badge — added 2026-09-01 per the frontend team's PDP
    // variants spec (option (b) from their handoff: reuse the same
    // booking-volume ranking already built for GET /customer/packages/popular,
    // scoped within this packageGroupId). Same EXCLUDED_FROM_POPULARITY_COUNT
    // reasoning as getPopularPackages — Declined/Cancelled bookings never
    // really happened, don't count as demand. Returns a bookingsCount per
    // variant (not just a single winner) so the frontend can pick the max
    // itself if it wants to, per their own "or a bookingsCount per variant"
    // suggestion — mostBookedVariantId is provided too since most callers
    // just need the one id.
    const packageIds = packages.map((pkg) => String(pkg._id));
    const bookingCounts = await Booking.aggregate([
      { $match: { packageId: { $in: packageIds }, status: { $nin: EXCLUDED_FROM_POPULARITY_COUNT } } },
      { $group: { _id: "$packageId", bookingsCount: { $sum: 1 } } },
    ]);
    const countByPackageId = new Map(bookingCounts.map((b) => [String(b._id), b.bookingsCount]));

    let mostBookedVariantId = null;
    let maxCount = 0;
    packages.forEach((pkg) => {
      const count = countByPackageId.get(String(pkg._id)) || 0;
      pkg.bookingsCount = count;
      if (count > maxCount) {
        maxCount = count;
        mostBookedVariantId = pkg._id;
      }
    });
    // Every variant tied at 0 real bookings isn't "most booked" by anything
    // — badging one arbitrarily would be misleading, so only surface a
    // winner once at least one real booking actually exists.
    if (maxCount === 0) mostBookedVariantId = null;

    return res.status(200).json({
      status: "SUCCESS",
      count: packages.length,
      packageGroupId: normalizeGroupId(packageGroupId),
      selectedVariantId,
      mostBookedVariantId,
      packages,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch package group variants", error: error.message });
  }
};

/**
 * @desc Single vendor's public profile — REAL GAP FOUND 2026-08-21 while
 * auditing the Cart page (Eventory_V2_frontend's src/lib/vendorPublicApi.ts,
 * used by customer-cart's getCartPageData.ts to resolve a vendorName/avatar
 * per cart line). No /customer/vendors/:id endpoint existed, so the
 * frontend was calling the VENDOR-MANAGEMENT router's internal
 * GET /vendors/:id (its own code comment says as much) — confirmed via a
 * live call that WITHOUT its optional ?select= param, that route returns
 * the FULL vendor document: phone, email, bankDetails, aadharNumber,
 * panNumber, gstNumber, gstCertificate/fssaiLicense/tradeLicense document
 * URLs, agreementDocUrl, faceMatchScore — the entire KYC/banking surface,
 * on a public unauthenticated route, only "safe" today because every
 * current caller happens to always pass the right ?select=. This endpoint
 * is the proper, safe replacement: server-enforced PUBLIC_VENDOR_FIELDS,
 * never a client-controlled field list.
 */
export const getVendorDetail = async (req, res) => {
  try {
    const { vendorId } = req.params;
    if (!vendorId || !String(vendorId).trim()) {
      return res.status(400).json({ status: "FAILED", message: "Invalid vendorId" });
    }

    // Deactivated, Unlive and under-50%-complete vendors 404 — see
    // utils/customerVisibility.js.
    const query = mongoose.Types.ObjectId.isValid(vendorId)
      ? { $or: [{ _id: vendorId }, { id: vendorId }], ...VISIBLE_VENDOR_FILTER }
      : { id: vendorId, ...VISIBLE_VENDOR_FILTER };

    const vendor = await Vendor.findOne(query)
      .select(PUBLIC_VENDOR_FIELDS)
      .lean();

    if (!vendor) {
      return res.status(404).json({ status: "FAILED", message: "Vendor not found" });
    }

    return res.status(200).json({ status: "SUCCESS", vendor });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch vendor", error: error.message });
  }
};

/**
 * @desc Standalone, paginated/filterable/sortable review listing for a
 * vendor (across every one of their packages) — the "Review Page" /
 * vendor-profile use case the PDP's embedded top-10 (Step 8) doesn't cover.
 * Public, no auth.
 */
export const getVendorReviews = async (req, res) => {
  try {
    const { vendorId } = req.params;
    if (!vendorId || !String(vendorId).trim()) {
      return res.status(400).json({ status: "FAILED", message: "Invalid vendorId" });
    }

    const { minRating, sort, page, limit } = req.query;

    // Review.vendorId is a loose String ref, so it may hold either the
    // Vendor's Mongo _id or its business-facing "VEN..." id — the same
    // ambiguity as WishlistItem.vendorId and Package.vendorId. Matching
    // only the form the caller happened to pass would return an empty
    // review list for a vendor who genuinely has reviews, which reads as
    // "reviews are broken" rather than "no reviews yet". Resolved to the
    // vendor first, then matched against both forms.
    const vendor = await Vendor.findOne(
      mongoose.Types.ObjectId.isValid(vendorId)
        ? { $or: [{ _id: vendorId }, { id: vendorId }] }
        : { id: vendorId }
    )
      .select("_id id")
      .lean();

    const vendorIdForms = vendor
      ? [String(vendor._id), vendor.id].filter(Boolean)
      : [String(vendorId)];

    // A hidden vendor (utils/customerVisibility.js) lists no reviews.
    const match = { vendorId: { $in: vendorIdForms, $nin: await hiddenVendorKeys() }, status: "Published" };
    if (minRating) match.rating = { $gte: minRating };

    const sortMap = {
      recent: { createdAt: -1 },
      highest: { rating: -1, createdAt: -1 },
      lowest: { rating: 1, createdAt: -1 },
    };

    const [items, total, aggregate] = await Promise.all([
      Review.find(match)
        .sort(sortMap[sort])
        .skip((page - 1) * limit)
        .limit(limit)
        .populate({ path: "customerId", select: "name profilePicture" })
        .populate({ path: "packageId", select: "step1_eventAndCrew.packageName" })
        .lean(),
      Review.countDocuments(match),
      computeReviewAggregate(match),
    ]);

    return res.status(200).json({
      status: "SUCCESS",
      count: items.length,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      items,
      aggregate,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch vendor reviews", error: error.message });
  }
};

/**
 * @desc Standalone, paginated/filterable/sortable review listing for one
 * package — same shape as getVendorReviews, scoped narrower. Public, no
 * auth. Distinct from the PDP's embedded reviews section (Step 8): this is
 * the dedicated "see all reviews" page, with real pagination/sort/filter
 * and the full distribution + category breakdown.
 */
export const getPackageReviews = async (req, res) => {
  try {
    const { packageId } = req.params;
    if (!packageId || !String(packageId).trim()) {
      return res.status(400).json({ status: "FAILED", message: "Invalid packageId" });
    }

    const { minRating, sort, page, limit } = req.query;
    const match = { packageId: String(packageId), status: "Published", ...(await visibleVendorIdClause()) };
    if (minRating) match.rating = { $gte: minRating };

    const sortMap = {
      recent: { createdAt: -1 },
      highest: { rating: -1, createdAt: -1 },
      lowest: { rating: 1, createdAt: -1 },
    };

    const [items, total, aggregate] = await Promise.all([
      Review.find(match)
        .sort(sortMap[sort])
        .skip((page - 1) * limit)
        .limit(limit)
        .populate({ path: "customerId", select: "name profilePicture" })
        .lean(),
      Review.countDocuments(match),
      computeReviewAggregate(match),
    ]);

    return res.status(200).json({
      status: "SUCCESS",
      count: items.length,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      items,
      aggregate,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch package reviews", error: error.message });
  }
};

/**
 * @desc Site-wide "Loved by X Happy Customers" carousel on the landing page
 * — the top N Published reviews across the WHOLE platform, not scoped to
 * one package/vendor (getVendorReviews/getPackageReviews above are both
 * scoped). Requested by the frontend team as GET
 * /customer/reviews/featured?limit=8&minRating=4 — built exactly to their
 * own proposed spec (see getFeaturedReviews's doc comment in
 * customerDiscoveryApi.ts on the frontend), used verbatim rather than
 * inventing a different shape. Public, no auth, read-only.
 *
 * Response is pre-flattened per that spec — { status, items: [{ _id,
 * rating, comment, createdAt, customerName, customerAvatar, packageName }] }
 * — deliberately NOT the same shape as getVendorReviews/getPackageReviews
 * (full populated docs + pagination + aggregate): this is a small,
 * fixed-size carousel feed, not a paginated "see all reviews" listing, so
 * there's no total/page/aggregate to report.
 *
 * Sort is fixed (rating desc, then createdAt desc — "highest-rated, most
 * recent" per the spec), not a query param — unlike getVendorReviews/
 * getPackageReviews's user-selectable recent/highest/lowest, a curated
 * carousel has one obvious ordering, not several.
 *
 * NOTE (flagged by the frontend team, not something to fix here — a
 * separate, not-yet-built step per Review.js's own doc comment): there is
 * no review-SUBMISSION endpoint yet, so customer_reviews may currently hold
 * few or zero real entries. An empty/short items[] is therefore expected
 * behaviour right now, not a bug in this endpoint — callers should fall
 * back to static content until real reviews start flowing in.
 */
export const getFeaturedReviews = async (req, res) => {
  try {
    const { limit, minRating } = req.query;
    const match = { status: "Published", ...(await visibleVendorIdClause()) };
    if (minRating) match.rating = { $gte: minRating };

    const reviews = await Review.find(match)
      .sort({ rating: -1, createdAt: -1 })
      .limit(limit)
      .populate({ path: "customerId", select: "name profilePicture" })
      .populate({ path: "packageId", select: "step1_eventAndCrew.packageName" })
      .lean();

    const items = reviews.map((r) => ({
      _id: r._id,
      rating: r.rating,
      comment: r.comment,
      createdAt: r.createdAt,
      customerName: r.customerId?.name || null,
      customerAvatar: r.customerId?.profilePicture || null,
      packageName: r.packageId?.step1_eventAndCrew?.packageName || null,
    }));

    return res.status(200).json({ status: "SUCCESS", items });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch featured reviews", error: error.message });
  }
};

/**
 * @desc Facet/taxonomy endpoint for the package listing page's filter UI:
 * the actual distinct values live inventory currently has, not a hardcoded
 * list. Nothing in this repo defines a static master taxonomy (no shared
 * enum of event categories/cities exists on the backend — see info.txt
 * PART 3), so deriving facets from real Live packages/active vendors is the
 * only option that doesn't fabricate data that might not match what's
 * actually bookable.
 */
export const getPackageFilters = async (req, res) => {
  try {
    // Optional — a category tab (e.g. the package listing's Decorator tab)
    // asks for this to get an Event Type list scoped to just ITS OWN vendor
    // type, so it never offers an option (like "Workshop", Photographer-
    // only) that can only ever resolve to "no packages found" for that tab.
    // Omitted entirely by the page's initial "All" load.
    const { vendorType: scopeVendorType } = req.query;
    // An aggregate $match is not cast; the hidden keys are strings, like
    // every stored Package.vendorId.
    const [eventCategories, [facets]] = await Promise.all([
      getLiveEventCategories(scopeVendorType || undefined),
      Package.aggregate([
        { $match: { packageStatus: "Live", ...(await visibleVendorIdClause()) } },
        {
          $facet: {
            vendorTypes: [{ $group: { _id: "$vendorType" } }, { $sort: { _id: 1 } }],
            priceRange: [
              {
                $group: {
                  _id: null,
                  min: { $min: "$step3_policiesAndCharges.packagePricing.price" },
                  max: { $max: "$step3_policiesAndCharges.packagePricing.price" },
                },
              },
            ],
            guestRange: [
              {
                $group: {
                  _id: null,
                  minGuests: { $min: "$step1_eventAndCrew.capacity.minGuests" },
                  maxGuests: { $max: "$step1_eventAndCrew.capacity.maxGuests" },
                },
              },
            ],
            vendorIds: [{ $group: { _id: "$vendorId" } }],
          },
        },
      ]),
    ]);

    // .filter(Boolean) alone isn't enough here — it drops null/undefined
    // but not a malformed vendorId (e.g. a stray business-id string like
    // "VEN20260512181520098" instead of a real ObjectId, however it got
    // there). Package.vendorId is a ref, not a validated foreign key, so
    // Mongoose never enforces the shape on write — one bad document was
    // enough to make Vendor.distinct's $in cast throw and 500 this shared
    // filters endpoint for every customer. Reported by the frontend team
    // 2026-08-13, confirmed against the actual error/code, fixed by
    // validating shape before it ever reaches the query.
    //
    // ...but validating the shape is only half of it: keeping ONLY castable
    // ObjectIds means that on today's real data the list comes out EMPTY,
    // because per resolveVendor.js every currently-seeded Package.vendorId
    // holds the business-facing id string rather than the Vendor._id. The
    // endpoint stopped 500ing and started returning `cities: []` forever
    // instead, which is why the "Service Localities" filter had nothing to
    // offer. Matched both ways here, the same fallback resolveVendorForPackage
    // already encodes.
    //
    // Every raw value is also tried against Vendor.id, not just the ones
    // that failed the ObjectId cast: isValid() returns true for ANY 12-char
    // string, so a short business id would otherwise be silently routed to
    // the _id branch alone and match nothing. Overlap between the two
    // branches is harmless for a distinct().
    const rawVendorIds = facets.vendorIds.map((v) => v._id).filter(Boolean);
    const castableIds = rawVendorIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    const vendorIdMatches = [];
    if (castableIds.length) vendorIdMatches.push({ _id: { $in: castableIds } });
    if (rawVendorIds.length) vendorIdMatches.push({ id: { $in: rawVendorIds.map(String) } });

    const cities = vendorIdMatches.length
      ? await Vendor.distinct("city", { $or: vendorIdMatches, city: { $nin: [null, ""] }, ...VISIBLE_VENDOR_FILTER })
      : [];

    return res.status(200).json({
      status: "SUCCESS",
      filters: {
        eventCategories,
        vendorTypes: facets.vendorTypes.map((f) => f._id),
        cities: cities.sort(),
        priceRange: facets.priceRange[0] || { min: null, max: null },
        guestRange: facets.guestRange[0] || { minGuests: null, maxGuests: null },
        sortOptions: ["newest", "price_asc", "price_desc", "rating"],
      },
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch package filters", error: error.message });
  }
};

/**
 * @desc Facet/taxonomy endpoint for the vendor listing page's filter UI —
 * same "derive from real data" reasoning as getPackageFilters.
 */
/**
 * GET /api/customer/location/cities — the distinct city/district labels
 * Eventory operates in, derived from the same serviceablePincodes.json the
 * PDP's location-serviceability check reads (see utils/serviceability.js).
 * Feeds the navbar location modal's district picker.
 */
/**
 * @desc Typeahead for the PDP's event-location box: localities and pincodes
 * in the serviceable Delhi NCR dataset that match what the customer has typed,
 * so they can choose one (which carries its pincode) instead of needing to
 * know the pincode themselves.
 */
export const suggestLocations = async (req, res) => {
  const q = String(req.query.q || "").slice(0, 60);
  res.status(200).json({ success: true, data: await suggestLocationsWithFallback(q, 8) });
};

export const getServiceableCities = async (req, res) => {
  res.status(200).json({ success: true, data: listServiceableCities() });
};

export const getVendorFilters = async (req, res) => {
  try {
    // Optional — a category tab (e.g. the vendor listing's Decorator tab)
    // asks for this to get an Event Type list scoped to just ITS OWN vendor
    // type, same as getPackageFilters' own vendorType param, so a tab never
    // offers an event type that only exists on a different vendor type's
    // Live packages. Omitted entirely by the page's initial "All" load.
    const { vendorType: scopeVendorType } = req.query;
    const [eventCategories, [facets]] = await Promise.all([
      // Sourced from LIVE PACKAGES, not Vendor.eventCategories (what a
      // vendor self-declared at onboarding) — a vendor can claim a category
      // with zero Live packages actually tagged that way, which used to
      // make this filter offer an option that always landed on "no
      // packages found". See liveEventCategoriesCache.js's own comment.
      getLiveEventCategories(scopeVendorType || undefined),
      Vendor.aggregate([
        { $match: VISIBLE_VENDOR_FILTER },
        {
          $facet: {
            vendorTypes: [
              { $match: { vendorType: { $nin: [null, ""] } } },
              { $group: { _id: "$vendorType" } },
              { $sort: { _id: 1 } },
            ],
            cities: [{ $match: { city: { $nin: [null, ""] } } }, { $group: { _id: "$city" } }, { $sort: { _id: 1 } }],
          },
        },
      ]),
    ]);

    return res.status(200).json({
      status: "SUCCESS",
      filters: {
        vendorTypes: facets.vendorTypes.map((f) => f._id),
        eventCategories,
        cities: facets.cities.map((f) => f._id),
        sortOptions: ["rating", "newest"],
        // "response-rate" sort is NOT offered: Vendor.js has no responseRate
        // (or equivalent) field to sort on. Adding one is a Vendor schema
        // change — vendor-authored code — so this is flagged in info.txt
        // rather than invented here.
      },
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch vendor filters", error: error.message });
  }
};

/**
 * "Recommended" vendor ranking: profile completion, number of locations
 * served and number of bookings, each scaled against the best vendor in the
 * current result set (0..1) and blended. Ties fall back to rating, then
 * newest. Scoring needs every matching vendor, so it loads the few fields it
 * needs for all of them, ranks, and only then fetches the requested page.
 */
const RANK_WEIGHTS = { completion: 0.35, locations: 0.3, bookings: 0.35 };

function countServedLocations(serviceAreas) {
  if (!Array.isArray(serviceAreas)) return 0;
  let count = 0;
  for (const item of serviceAreas) {
    if (typeof item === "string") count += item.trim() ? 1 : 0;
    else if (item && typeof item === "object") {
      count += 1 + (Array.isArray(item.sublocalities) ? item.sublocalities.length : 0);
    }
  }
  return count;
}

async function findRankedVendors(query, page, limit) {
  const candidates = await Vendor.find(query)
    .select("id serviceAreas rating reviewsCount createdAt verification.completionPercent")
    .lean();
  const total = candidates.length;
  if (total === 0) return { vendors: [], total: 0 };

  // Booking.vendorId is a string holding either the Vendor _id or its "VEN…" id.
  const keys = candidates.flatMap((v) => [String(v._id), v.id && String(v.id)]).filter(Boolean);
  const bookingRows = await Booking.aggregate([
    { $match: { vendorId: { $in: keys }, status: { $nin: EXCLUDED_FROM_POPULARITY_COUNT } } },
    { $group: { _id: "$vendorId", count: { $sum: 1 } } },
  ]);
  const bookingsByKey = new Map(bookingRows.map((r) => [String(r._id), r.count]));

  const rows = candidates.map((v) => ({
    _id: v._id,
    completion: Number(v.verification?.completionPercent) || 0,
    locations: countServedLocations(v.serviceAreas),
    bookings: (bookingsByKey.get(String(v._id)) || 0) + (v.id ? bookingsByKey.get(String(v.id)) || 0 : 0),
    rating: v.rating || 0,
    reviews: v.reviewsCount || 0,
    createdAt: new Date(v.createdAt || 0).getTime(),
  }));
  const max = (key) => Math.max(1, ...rows.map((r) => r[key]));
  const [maxCompletion, maxLocations, maxBookings] = [max("completion"), max("locations"), max("bookings")];
  for (const r of rows) {
    r.score =
      RANK_WEIGHTS.completion * (r.completion / maxCompletion) +
      RANK_WEIGHTS.locations * (r.locations / maxLocations) +
      RANK_WEIGHTS.bookings * (r.bookings / maxBookings);
  }
  rows.sort(
    (a, b) => b.score - a.score || b.rating - a.rating || b.reviews - a.reviews || b.createdAt - a.createdAt
  );

  const pageIds = rows.slice((page - 1) * limit, page * limit).map((r) => r._id);
  const docs = await Vendor.find({ _id: { $in: pageIds } })
    .select(PUBLIC_VENDOR_FIELDS)
    .lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  return { vendors: pageIds.map((id) => byId.get(String(id))).filter(Boolean), total };
}

/**
 * @desc Browse/search active (non-deactivated) vendors by type, event
 * category, and city.
 */
export const browseVendors = async (req, res) => {
  try {
    const { q, vendorType, eventCategory, city, sort, page, limit } = req.query;

    // Only vendors customers may see: not deactivated, not Unlive, at least
    // 50% complete — see utils/customerVisibility.js.
    const query = { ...VISIBLE_VENDOR_FILTER };

    if (vendorType) query.vendorType = { $regex: vendorTypePattern(vendorType), $options: "i" };

    // `city` and `q` are each a set of alternatives, so neither can own the
    // top-level $or — with both applied, the second would overwrite the
    // first and silently widen the results. Collected into $and instead, so
    // they intersect the way the two separate controls imply.
    const and = [];

    // Sourced from LIVE PACKAGES, not Vendor.eventCategories (what a vendor
    // self-declared at onboarding) — same fix as getVendorFilters/
    // liveEventCategoriesCache.js, and for the same reason: a vendor can
    // claim "Baby Shower Decoration" with zero Live packages actually
    // tagged that way, which would otherwise surface (or hide) vendors that
    // don't actually match what the filter option promises. Comma-separated
    // = OR across several categories (the sidebar's multi-select), same
    // convention as browsePackages' own eventCategory handling.
    if (eventCategory) {
      const categories = String(eventCategory)
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      if (categories.length) {
        const pattern = categories.map((c) => `^${escapeRegex(c)}$`).join("|");
        const matchingPackages = await Package.find({
          packageStatus: "Live",
          "step1_eventAndCrew.eventCategories": { $elemMatch: { $regex: pattern, $options: "i" } },
        })
          .select("vendorId")
          .lean();
        const rawVendorIds = [...new Set(matchingPackages.map((p) => String(p.vendorId)).filter(Boolean))];
        // Package.vendorId is inconsistently stored (real Vendor._id on
        // newer documents, the business-facing "VEN..." id string on seeded
        // ones) — same dual-match pattern getPackageFilters' own vendorId
        // resolution already uses, see that function's comment.
        const castableIds = rawVendorIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
        const vendorIdMatches = [];
        if (castableIds.length) vendorIdMatches.push({ _id: { $in: castableIds } });
        if (rawVendorIds.length) vendorIdMatches.push({ id: { $in: rawVendorIds } });
        // No matching package at all must exclude every vendor, not silently
        // widen to "no eventCategory filter applied".
        and.push(vendorIdMatches.length ? { $or: vendorIdMatches } : { _id: "__no_such_vendor__" });
      }
    }

    // `city` doubles as the vendor listing's "Service Localities" filter —
    // real bug (reported): that sidebar used to offer raw Vendor.city facet
    // values (often full addresses, not clean locality names — see
    // customerVendorLocation known gotcha) and only narrowed the single
    // already-loaded page client-side, the same class of bug eventCategory
    // had before it was fixed to refetch server-side. Now the sidebar's
    // options are the 9 curated main areas (serviceLocalities.js, same list
    // as the Become a Vendor page's "We are live in 200+ Localities"), and
    // picking one here is expanded to [area name, ...its real localities]
    // so it matches a vendor whose `serviceAreas.area` IS that chip
    // (the common case — vendor onboarding stores the whole area as one
    // chip), OR whose serviceAreas.sublocalities/legacy string array names
    // one of that area's specific localities. Comma-separated = OR across
    // several areas, same convention eventCategory already uses. A `city`
    // value that isn't one of the 9 curated areas (e.g. a literal city/
    // pincode-derived name from elsewhere) falls back to the original
    // single-value exact/service-area match, unchanged.
    if (city) {
      const cityValues = String(city)
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      const cityOr = cityValues.flatMap((value) => {
        const knownArea = isKnownServiceArea(value) ? findServiceArea(value) : null;
        if (!knownArea) {
          const rx = { $regex: `^${escapeRegex(value)}$`, $options: "i" };
          return [{ city: rx }, ...serviceAreaRegexClauses(rx)];
        }
        const namePattern = [knownArea.area, ...knownArea.localities]
          .map((name) => `^${escapeRegex(name)}$`)
          .join("|");
        const rx = { $regex: namePattern, $options: "i" };
        return [{ city: rx }, ...serviceAreaRegexClauses(rx)];
      });
      if (cityOr.length) and.push({ $or: cityOr });
    }

    // Free-text search over the fields a customer would actually type into
    // the vendor listing's search box — who the vendor is, what they do and
    // where they work. Substring (not anchored) so "deco" finds
    // "Decorator", matching how the packages search behaves.
    if (q) {
      const rx = { $regex: escapeRegex(q), $options: "i" };
      and.push({
        $or: [
          { pocName: rx },
          { description: rx },
          { vendorType: rx },
          { city: rx },
          ...serviceAreaRegexClauses(rx),
          { eventCategories: rx },
        ],
      });
    }

    if (and.length) query.$and = and;

    const sortMap = {
      rating: { rating: -1, reviewsCount: -1 },
      newest: { createdAt: -1 },
    };

    let vendors;
    let total;
    if (sort === "recommended") {
      ({ vendors, total } = await findRankedVendors(query, page, limit));
    } else {
      [vendors, total] = await Promise.all([
        Vendor.find(query)
          .select(PUBLIC_VENDOR_FIELDS)
          .sort(sortMap[sort] || sortMap.rating)
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        Vendor.countDocuments(query),
      ]);
    }

    // A vendor's card used to show only their single self-declared
    // Vendor.vendorType, even though a vendor can have Live packages under
    // OTHER vendorTypes too (Package.vendorType is its own discriminator
    // field, set per-package at creation — nothing ties it to the owning
    // Vendor's own vendorType). Real bug (reported 2026-10-30): a vendor
    // with, say, both Decorator and Caterer packages would only ever show
    // "Decorator" on the listing card. Fixed by looking at what the vendor
    // actually has Live, same dual vendorId-shape match
    // (ObjectId on newer docs, the "VEN..." string id on seeded ones) the
    // eventCategory filter above already uses for the same reason.
    if (vendors.length > 0) {
      const objectIdVendorIds = vendors.map((v) => v._id).filter(Boolean);
      const stringVendorIds = vendors.map((v) => v.id).filter(Boolean);
      const liveVendorPackages = await Package.find({
        packageStatus: "Live",
        vendorId: { $in: [...objectIdVendorIds, ...stringVendorIds] },
      })
        .select("vendorId vendorType")
        .lean();

      // Keyed by every identifier a vendor could be referenced by, so a
      // package found via either id shape lands on the right vendor.
      const vendorIndexById = new Map();
      vendors.forEach((v, index) => {
        if (v._id) vendorIndexById.set(String(v._id), index);
        if (v.id) vendorIndexById.set(String(v.id), index);
      });

      const categoriesByVendor = vendors.map(() => new Set());
      for (const pkg of liveVendorPackages) {
        const index = vendorIndexById.get(String(pkg.vendorId));
        if (index !== undefined && pkg.vendorType) categoriesByVendor[index].add(pkg.vendorType);
      }

      vendors.forEach((vendor, index) => {
        const categories = [...categoriesByVendor[index]];
        // No Live package yet (a brand-new vendor) — fall back to the
        // single type they declared at onboarding rather than an empty list.
        vendor.categories = categories.length > 0 ? categories : [vendor.vendorType].filter(Boolean);
      });
    }

    return res.status(200).json({
      status: "SUCCESS",
      count: vendors.length,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      vendors,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to browse vendors", error: error.message });
  }
};

/**
 * The Become a Vendor hero's "Total Number of Vendors on Eventory" stat —
 * real bug fixed (PM reported 2026-11-02): the frontend previously read
 * browseVendors' `.total` off a `?limit=1` call, which is filtered by
 * VISIBLE_VENDOR_FILTER (excludes deactivated/Unlive vendors and anyone
 * under 50% onboarding completion) — a number meant for "how many vendors
 * can a customer actually browse", not "how many vendors has Eventory
 * signed up", which is what this stat is supposed to be bragging about.
 * This counts every Vendor document, unfiltered.
 */
export const getVendorsTotalCount = async (req, res) => {
  try {
    const total = await Vendor.countDocuments({});
    return res.status(200).json({ status: "SUCCESS", total });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to count vendors", error: error.message });
  }
};

// Builds a Mongo aggregation $project stage from the same space-separated
// field-list strings .select() takes, so the rating-sort aggregation branch
// returns exactly the same shape as the normal .find().select().populate()
// path above (dot-paths become nested $project objects; "vendorId" is
// special-cased since $lookup already replaced it with a joined
// sub-document that needs its own field whitelist, not a passthrough).
function projectionFromFieldList(packageFields, vendorFields) {
  const project = {};
  for (const field of packageFields.split(/\s+/).filter(Boolean)) {
    setDeep(project, field.split("."), 1);
  }
  for (const field of vendorFields.split(/\s+/).filter(Boolean)) {
    setDeep(project, ["vendorId", ...field.split(".")], 1);
  }
  return project;
}

function setDeep(obj, path, value) {
  const [head, ...rest] = path;
  if (rest.length === 0) {
    obj[head] = value;
  } else {
    obj[head] = typeof obj[head] === "object" ? obj[head] : {};
    setDeep(obj[head], rest, value);
  }
}

// Vendor.vendorType is NOT stored as the clean enum that Package.vendorType
// uses. Real values include the spaced spelling ("DJ Artist"), the
// human-readable trade name ("Photography and Videography" where the enum
// says "PAV"), and comma-joined lists for vendors who do several things
// ("Caterer, Decorator, DJ Artist, ..."). An anchored exact match returned
// nothing for four of the six category tabs even though vendors of those
// types exist.
//
// So the match is built as a tolerant, UNANCHORED pattern: word boundaries
// may be spaced or not, known aliases are folded in, and because it is
// unanchored it also finds the type inside a comma-joined list — which is
// correct, a vendor listing "Caterer, Decorator" genuinely belongs under
// both tabs.
const VENDOR_TYPE_ALIASES = {
  // The enum is an abbreviation; vendors type out the trade.
  PAV: ["PAV", "Photography and Videography", "Photographer"],
};

function vendorTypePattern(vendorType) {
  const aliases = VENDOR_TYPE_ALIASES[vendorType] || [vendorType];
  return aliases
    .map((alias) =>
      alias
        // "DJArtist" -> "DJ Artist", "MakeupArtist" -> "Makeup Artist"
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .replace(/([a-z\d])([A-Z])/g, "$1 $2")
        .split(/\s+/)
        .filter(Boolean)
        .map(escapeRegex)
        // Whitespace between words is optional, so both spellings match.
        .join("\\s*")
    )
    .join("|");
}

// Escapes regex metacharacters in user-supplied filter strings before they're
// interpolated into a $regex — otherwise a filter value like "a.*" or "(" is
// treated as a pattern instead of a literal, either erroring or matching far
// more broadly than the customer typed.
function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * GET /packages/:packageId/cancellation-schedule?eventDate=YYYY-MM-DD
 *
 * Refund tiers for a package before anything is booked, produced by the
 * cancellation engine (see services/policy/cancellationScheduleService.js).
 */
export const getPackageCancellationSchedule = async (req, res) => {
  try {
    const { packageId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(packageId)) {
      return res.status(400).json({ status: "FAILED", message: "Invalid packageId" });
    }
    const raw = String(req.query?.eventDate || "");
    const eventDate = /^\d{4}-\d{2}-\d{2}/.test(raw) ? new Date(raw.slice(0, 10) + "T00:00:00.000Z") : null;
    if (!eventDate || Number.isNaN(eventDate.getTime())) {
      return res.status(400).json({ status: "FAILED", message: "eventDate (YYYY-MM-DD) is required" });
    }

    const pkg = await Package.findOne({ _id: packageId, packageStatus: "Live", ...(await visibleVendorIdClause()) })
      .select("vendorType step3_policiesAndCharges.policyProfile")
      .lean();
    if (!pkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found or not currently available" });
    }

    const schedule = await buildCancellationSchedule({
      vendorType: pkg.vendorType,
      policyProfile: pkg.step3_policiesAndCharges?.policyProfile ?? null,
      eventDate,
    });
    return res.status(200).json({ status: "SUCCESS", packageId, schedule });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to build cancellation schedule", error: error.message });
  }
};
