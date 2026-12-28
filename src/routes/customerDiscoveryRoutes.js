import express from "express";
import {
  browsePackages,
  browseVendors,
  getFeaturedReviews,
  getPackageFilters,
  getVendorFilters,
  getPackageDetail,
  getPackageGroupVariants,
  getPackageReviews,
  getPackageServiceability,
  getPackageCancellationSchedule,
  getPackageSlots,
  getPopularPackages,
  getPackagesByTopEventTypes,
  getServiceableCities,
  suggestLocations,
  getVendorDetail,
  getVendorReviews,
  getVendorsTotalCount,
} from "../controllers/customerDiscoveryController.js";
import { publicBrowseLimiter } from "../middlewares/rateLimiters.js";
import { recordView } from "../controllers/packageAnalyticsController.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import {
  browsePackagesQuerySchema,
  browseVendorsQuerySchema,
  featuredReviewsQuerySchema,
  packageDetailQuerySchema,
  packageSlotsQuerySchema,
  popularPackagesQuerySchema,
  topEventTypePackagesQuerySchema,
  reviewsQuerySchema,
} from "../validators/customerDiscoveryValidators.js";

const router = express.Router();

/**
 * Public, no-auth discovery routes — Phase 1 Step 6 of the customer build
 * plan. Mounted at /api/customer in src/routes/index.js, so this file's own
 * paths (/packages, /vendors) resolve to /api/customer/packages and
 * /api/customer/vendors. Kept as one router since both are currently thin,
 * closely-related read-only GETs; split into separate files if either grows
 * enough sibling endpoints (detail/PDP routes, etc.) to warrant it.
 */

/**
 * @swagger
 * /api/customer/packages:
 *   get:
 *     summary: Browse/search Live packages
 *     description: |
 *       Public, read-only. Returns only packages with packageStatus "Live".
 *       All query params are optional filters.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Free-text search — matched against package name, event categories, and vendor business name
 *         example: birthday
 *       - in: query
 *         name: eventCategory
 *         schema: { type: string }
 *         example: Wedding
 *       - in: query
 *         name: vendorType
 *         schema: { type: string, enum: [Caterer, Decorator, PAV, DJArtist, MakeupArtist, VenueProvider] }
 *       - in: query
 *         name: city
 *         schema: { type: string }
 *         description: Matched against the owning vendor's city or serviceAreas
 *       - in: query
 *         name: guests
 *         schema: { type: integer }
 *         description: Must fall within the package's capacity.minGuests/maxGuests
 *       - in: query
 *         name: date
 *         schema: { type: string, format: date }
 *         description: Excludes packages Blocked/Booked on this date
 *       - in: query
 *         name: minPrice
 *         schema: { type: number }
 *       - in: query
 *         name: maxPrice
 *         schema: { type: number }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [newest, price_asc, price_desc], default: newest }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 50 }
 *     responses:
 *       200: { description: Paginated list of Live packages, vendor populated with a public-safe field whitelist }
 *       400: { description: Invalid query parameters }
 */
router.get("/packages", publicBrowseLimiter, validateRequest(browsePackagesQuerySchema, "query"), browsePackages);

/**
 * @swagger
 * /api/customer/packages/filters:
 *   get:
 *     summary: Filter/sort taxonomy for the package listing page
 *     description: |
 *       Returns the DISTINCT values actually present across Live packages
 *       right now (event categories, vendor types, cities, price range,
 *       guest range) plus the supported sort keys — not a hardcoded master
 *       list, since none exists anywhere in this backend today. Values are
 *       always in sync with what's actually bookable.
 *     tags: [Customer Discovery]
 *     responses:
 *       200: { description: Available filter facets and sort options }
 */
router.get("/packages/filters", publicBrowseLimiter, getPackageFilters);

/**
 * @swagger
 * /api/customer/reviews/featured:
 *   get:
 *     summary: Site-wide featured reviews for the landing page carousel
 *     description: |
 *       Public, read-only. The top N Published reviews across the WHOLE
 *       platform (not scoped to one package/vendor — see /packages/{packageId}/reviews
 *       and /vendors/{vendorId}/reviews for those), sorted highest-rated then
 *       most-recent. Pre-flattened response — no nested populate needed
 *       client-side. There is no review-submission endpoint yet, so items
 *       may currently be few or empty; callers should fall back to static
 *       content in that case.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 8, maximum: 50 }
 *       - in: query
 *         name: minRating
 *         schema: { type: integer, minimum: 1, maximum: 5 }
 *     responses:
 *       200: { description: Up to `limit` featured reviews }
 *       400: { description: Invalid query parameters }
 */
router.get("/reviews/featured", publicBrowseLimiter, validateRequest(featuredReviewsQuerySchema, "query"), getFeaturedReviews);

/**
 * @swagger
 * /api/customer/location/cities:
 *   get:
 *     summary: Serviceable cities/districts (navbar location picker)
 *     description: |
 *       Public, read-only. Distinct city/district labels Eventory operates
 *       in today, derived from the same serviceablePincodes.json dataset the
 *       PDP's location-serviceability check reads — not a hardcoded list, so
 *       it can never drift from what checkServiceability actually accepts.
 *     tags: [Customer Discovery]
 *     responses:
 *       200: { description: Sorted list of city/district labels }
 */
router.get("/location/cities", publicBrowseLimiter, getServiceableCities);

/**
 * @swagger
 * /api/customer/location/suggest:
 *   get:
 *     summary: Locality / pincode suggestions for the PDP event-location box
 *     description: |
 *       Public, read-only. Up to 8 localities or pincodes from the serviceable
 *       Delhi NCR dataset matching `q` (at least 2 characters), each with its
 *       pincode, so a customer can pick "Karol Bagh, CENTRAL DELHI, 110005"
 *       without knowing the pincode.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - { in: query, name: q, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Matching suggestions }
 */
router.get("/location/suggest", publicBrowseLimiter, suggestLocations);

/**
 * @swagger
 * /api/customer/packages/popular:
 *   get:
 *     summary: Landing page's "Packages Often Booked by our Customers" carousel
 *     description: |
 *       Public, read-only. Live packages ranked by real booking volume
 *       (Declined/Cancelled bookings excluded — they never actually
 *       happened). Same response shape as GET /packages (same package
 *       projection, same resolved/whitelisted vendor) so existing
 *       package-card mapping code can be reused as-is. If fewer than
 *       `limit` packages have any qualifying bookings yet, the rest are
 *       filled with the newest Live packages — usingFallback:true on the
 *       response flags when that happened.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 6, maximum: 30 }
 *     responses:
 *       200: { description: Up to `limit` Live packages, most-booked first }
 *       400: { description: Invalid query parameters }
 */
router.get("/packages/popular", publicBrowseLimiter, validateRequest(popularPackagesQuerySchema, "query"), getPopularPackages);

/**
 * @swagger
 * /api/customer/packages/top-event-types:
 *   get:
 *     summary: Packages for the most-booked event types
 *     description: |
 *       Public, read-only. `perType` Live packages for the most-booked event
 *       type, then the next, and so on, up to `limit`. Same package shape as
 *       GET /packages/popular.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, default: 12, maximum: 30 } }
 *       - { in: query, name: perType, schema: { type: integer, default: 2, maximum: 6 } }
 *     responses:
 *       200: { description: Packages grouped by event type, most-booked type first }
 *       400: { description: Invalid query parameters }
 */
router.get("/packages/top-event-types", publicBrowseLimiter, validateRequest(topEventTypePackagesQuerySchema, "query"), getPackagesByTopEventTypes);

/**
 * @swagger
 * /api/customer/packages/group/{packageGroupId}:
 *   get:
 *     summary: Sibling variants of one logical package (PDP's variant picker)
 *     description: |
 *       Public, read-only. Live-only replacement for the vendor-management
 *       router's internal GET /api/packages/group/:packageGroupId, which the
 *       PDP frontend was using as a stopgap (no packageStatus filter there —
 *       could leak Draft/Under Review/Deleted variants to a customer, and no
 *       vendor field whitelist). Added 2026-08-17. Each package now also
 *       carries a real bookingsCount (Declined/Cancelled bookings excluded),
 *       and the response's mostBookedVariantId names whichever variant has
 *       the highest — null if every variant is still tied at zero real
 *       bookings. Added 2026-09-01, per the PDP variants "Most booked" badge
 *       spec.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: path
 *         name: packageGroupId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Every Live variant of this package group (oldest first), each with a bookingsCount, plus mostBookedVariantId }
 *       400: { description: Invalid packageGroupId }
 *       404: { description: No Live variants found for this package group }
 */
router.get("/packages/group/:packageGroupId", publicBrowseLimiter, getPackageGroupVariants);

/**
 * @swagger
 * /api/customer/packages/{packageId}:
 *   get:
 *     summary: Package detail (PDP)
 *     description: |
 *       Public, read-only. 404s unless the package is packageStatus "Live".
 *       Returns the full package (event/crew details, add-ons/pricing,
 *       policies, media) plus three computed sections:
 *         - availability: best-effort, cross-checks the vendor's
 *           availabilityCalendar, declared weekly/time-slot working hours,
 *           and a live count of non-cancelled Bookings against
 *           bookingCapacity.dailyCapacity for the requested date.
 *         - pricingPreview: an ESTIMATE only (guest-tier + date-based
 *           dynamic pricing + GST) — never authoritative, always
 *           recomputed server-side at actual checkout.
 *         - reviews: Published reviews for this package if any exist yet,
 *           else falls back to the vendor's overall rating/reviewsCount.
 *       This route must stay registered AFTER /packages/filters — otherwise
 *       Express would match "filters" as this route's :packageId param.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: path
 *         name: packageId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: date
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: guests
 *         schema: { type: integer }
 *       - in: query
 *         name: time
 *         schema: { type: string }
 *         description: "HH:MM 24-hour, checked against the package's declared time slots"
 *     responses:
 *       200: { description: Package detail + availability + pricing preview + reviews }
 *       400: { description: Invalid packageId or query parameters }
 *       404: { description: Package not found or not Live }
 */
router.get(
  "/packages/:packageId",
  publicBrowseLimiter,
  validateRequest(packageDetailQuerySchema, "query"),
  getPackageDetail
);

/**
 * @swagger
 * /api/customer/packages/{packageId}/slots:
 *   get:
 *     summary: Bookable time slots for a package on a given date
 *     description: |
 *       Public, read-only, Live packages only. Returns workMode (FULL_DAY or
 *       TIME_SLOTS), whether the day is bookable at all (dayAvailable +
 *       reason), and for TIME_SLOTS packages the vendor's declared slots
 *       with a per-slot `available` flag. `value` ("HH:MM - HH:MM", 24h) is
 *       the format to send back as the cart line's timeSlot.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: path
 *         name: packageId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: date
 *         required: true
 *         schema: { type: string, format: date }
 *     responses:
 *       200: { description: Slots for the date }
 *       400: { description: Invalid packageId or missing/invalid date }
 *       404: { description: Package not found or not Live }
 */
/**
 * @swagger
 * /api/customer/packages/{packageId}/view:
 *   post:
 *     summary: Count one open of a package's detail page
 *     description: |
 *       Public — guests count too. Call once when the detail page opens, not
 *       on every re-fetch of GET /customer/packages/{packageId}. Feeds the
 *       vendor's package analytics; only Live packages are counted.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: path
 *         name: packageId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: View counted }
 *       400: { description: Invalid packageId }
 *       404: { description: Package not found or not Live }
 */
router.post("/packages/:packageId/view", publicBrowseLimiter, recordView);

router.get("/packages/:packageId/slots", publicBrowseLimiter, validateRequest(packageSlotsQuerySchema, "query"), getPackageSlots);

// REAL BUG FIXED: getPackageServiceability (the PDP's "does this vendor
// serve my location" check — see customerDiscoveryController.js's own doc
// comment on it) was fully implemented and imported by the frontend
// (customerPackageDetailApi.ts's getPackageServiceability) but never
// actually mounted as a route — every call 404'd, so the check silently
// always failed, and nothing anywhere ever blocked a booking from an
// unserviced location as a result.
router.get("/packages/:packageId/serviceability", publicBrowseLimiter, getPackageServiceability);

/**
 * @openapi
 * /api/customer/packages/{packageId}/cancellation-schedule:
 *   get:
 *     summary: Refund tiers by cancellation date for a package and event date, from the cancellation engine (no booking needed)
 *     parameters:
 *       - { in: path, name: packageId, required: true, schema: { type: string } }
 *       - { in: query, name: eventDate, required: true, schema: { type: string, example: "2027-02-14" } }
 *     responses:
 *       200: { description: "{ schedule: { tiers: [{ refundPercent, chargePercent, validFrom, validUntil, ... }] } }" }
 *       400: { description: Invalid packageId or eventDate }
 *       404: { description: Package not found or not Live }
 */
router.get("/packages/:packageId/cancellation-schedule", publicBrowseLimiter, getPackageCancellationSchedule);

/**
 * @swagger
 * /api/customer/packages/{packageId}/reviews:
 *   get:
 *     summary: Standalone, paginated review listing for one package
 *     description: |
 *       Public, read-only. The "see all reviews" page for a package — the
 *       PDP (Step 8) only embeds the 10 most recent. Returns real
 *       pagination/sort/filter plus a full rating aggregate: average,
 *       count, 1-5 star distribution, and a per-category breakdown
 *       computed from whatever categoryRatings keys are actually present
 *       on the matched reviews (no fixed category list is hardcoded — see
 *       src/models/Review.js).
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: path
 *         name: packageId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: minRating
 *         schema: { type: integer, minimum: 1, maximum: 5 }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [recent, highest, lowest], default: recent }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 50 }
 *     responses:
 *       200: { description: Paginated reviews + rating aggregate }
 *       400: { description: Invalid packageId or query parameters }
 */
router.get(
  "/packages/:packageId/reviews",
  publicBrowseLimiter,
  validateRequest(reviewsQuerySchema, "query"),
  getPackageReviews
);

/**
 * @swagger
 * /api/customer/vendors:
 *   get:
 *     summary: Browse/search active vendors
 *     description: |
 *       Public, read-only. Excludes deactivated vendors. Response fields are
 *       an explicit whitelist — never exposes phone/email/KYC/banking data.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: query
 *         name: vendorType
 *         schema: { type: string }
 *       - in: query
 *         name: eventCategory
 *         schema: { type: string }
 *       - in: query
 *         name: city
 *         schema: { type: string }
 *         description: Matched against city or serviceAreas
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [rating, newest], default: rating }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 50 }
 *     responses:
 *       200: { description: Paginated list of active vendors, public-safe fields only }
 *       400: { description: Invalid query parameters }
 */
router.get("/vendors", publicBrowseLimiter, validateRequest(browseVendorsQuerySchema, "query"), browseVendors);

/**
 * @swagger
 * /api/customer/vendors/filters:
 *   get:
 *     summary: Filter/sort taxonomy for the vendor listing page
 *     description: Same "derived from real data" reasoning as /packages/filters.
 *     tags: [Customer Discovery]
 *     responses:
 *       200: { description: Available filter facets and sort options }
 */
router.get("/vendors/filters", publicBrowseLimiter, getVendorFilters);

/**
 * @swagger
 * /api/customer/vendors/total-count:
 *   get:
 *     summary: Total number of vendors ever registered on Eventory
 *     description: |
 *       Public, read-only. UNFILTERED — includes deactivated, Unlive and
 *       incomplete-onboarding vendors, unlike every other vendor read in
 *       this router. Exists only for the Become a Vendor hero's
 *       "Total Number of Vendors on Eventory" stat, which is meant to
 *       brag about sign-ups, not how many are currently customer-browsable.
 *     tags: [Customer Discovery]
 *     responses:
 *       200: { description: Total vendor count }
 */
router.get("/vendors/total-count", publicBrowseLimiter, getVendorsTotalCount);

/**
 * @swagger
 * /api/customer/vendors/{vendorId}:
 *   get:
 *     summary: Single vendor's public profile
 *     description: |
 *       Public, read-only, excludes deactivated vendors. Server-enforced
 *       public-safe field whitelist (PUBLIC_VENDOR_FIELDS) — never a
 *       client-controlled ?select=, unlike the vendor-management router's
 *       internal GET /vendors/:id. Added 2026-08-21 after auditing the Cart
 *       page: no proper customer-facing single-vendor-detail endpoint
 *       existed, so the frontend was calling that internal route directly,
 *       which returns the FULL vendor document (phone/email/bank details/
 *       KYC documents) whenever ?select= is omitted.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: path
 *         name: vendorId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Vendor's public profile }
 *       400: { description: Invalid vendorId }
 *       404: { description: Vendor not found (or deactivated) }
 */
router.get("/vendors/:vendorId", publicBrowseLimiter, getVendorDetail);

/**
 * @swagger
 * /api/customer/vendors/{vendorId}/reviews:
 *   get:
 *     summary: Standalone, paginated review listing for a vendor (across all their packages)
 *     description: |
 *       Public, read-only. Same shape as /packages/{packageId}/reviews but
 *       scoped to every review a vendor has received, not one package —
 *       the "Review Page" / vendor-profile use case from the Customer
 *       Reviews & Social Proof Page PRD.
 *     tags: [Customer Discovery]
 *     parameters:
 *       - in: path
 *         name: vendorId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: minRating
 *         schema: { type: integer, minimum: 1, maximum: 5 }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [recent, highest, lowest], default: recent }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 50 }
 *     responses:
 *       200: { description: Paginated reviews + rating aggregate }
 *       400: { description: Invalid vendorId or query parameters }
 */
router.get(
  "/vendors/:vendorId/reviews",
  publicBrowseLimiter,
  validateRequest(reviewsQuerySchema, "query"),
  getVendorReviews
);

export default router;
