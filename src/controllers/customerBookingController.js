import mongoose from "mongoose";
import { customerChargeView } from "../services/extraChargeService.js";
import Vendor from "../models/Vendor.js";
import Booking, {
  PRE_ACCEPTANCE_STATUSES,
  TERMINAL_STATUSES,
  eventDayStarted,
  eventGroupFilter,
  isEventDay,
  isFullyPaid,
  slotOccupyingFilter,
} from "../models/Booking.js";
import Package from "../models/Package.js";
import { resolveVendorForPackage } from "../utils/resolveVendor.js";
import { releaseSlotIfUnused } from "../utils/releaseSlot.js";
import { parseSlotRange } from "../utils/packageAvailability.js";
import { utcDayRange } from "../utils/dateRange.js";
import { syncPackageBooked } from "./bookingController.js";
import { getOrCreateFinalInvoice, getOrCreateInvoiceForBooking, renderFinalInvoicePdf, renderInvoicePdf } from "../services/invoiceService.js";
import { withPricingBreakdown } from "../utils/pricingBreakdown.js";
import { round2 } from "../utils/money.js";
import { raiseBookingIssue } from "../services/bookingIssueService.js";
import { cancellationTerms } from "../utils/cancellationTerms.js";
import { getActiveRules } from "../services/commercial/ruleSetService.js";
import { evaluateLmc } from "../services/policy/lmcEngine.js";
import {
  previewBookingCancellation,
  recordCancellationLedgers,
  resolveBookingPolicyProfile,
  getLatestAcceptedRevision,
  createLmcRequestOnBooking,
} from "../services/policy/bookingPolicyService.js";
import { notifyBookingCancelled } from "../services/chatSlackNotifier.js";
import customerWhatsApp from "../services/customerWhatsAppEvents.js";
import {
  contextFromDeal,
  notifyVendor,
  resolveVendorActions,
} from "../services/vendorNotificationService.js";

/**
 * "My Bookings" dashboard — Phase 5 Step 20. Pure read-only projection over
 * the existing vendor-authored Booking model, scoped to the logged-in
 * customer's own customerId (real, per Phase 4 Step 19 — no phone-matching
 * needed for anything created through this flow). No vendor-side code
 * touched.
 *
 * *** KNOWN LIMITATION, tied to the still-open PART 5 Flag #4: *** the
 * final BRD's dashboard card shows a "vendor count" per booking, implying
 * one card can represent a multi-vendor ORDER. Booking.js has no field
 * correlating multiple Bookings created from the same checkout (no
 * groupId/checkoutSessionId — Phase 4 Step 19 didn't add one, deliberately,
 * pending that flag's resolution). This endpoint therefore lists ONE ROW
 * PER BOOKING (i.e. per vendor), not per order — the honest reflection of
 * what this data model can currently express, not a fabricated grouping.
 */

// Which Booking.status values fall under each dashboard tab. REWRITTEN
// 2026-08-27 — Booking.js's status enum changed vendor-side (prod merge):
// Pending/Accepted no longer exist, replaced by NewBooking/Viewed/
// InDiscussion/Confirmed. Built off the vendor's OWN exported groupings
// (PRE_ACCEPTANCE_STATUSES, TERMINAL_STATUSES) rather than re-guessing the
// new values by hand, so this stays correct automatically if that enum
// changes again. "Declined" stays bucketed under "cancelled" (same
// assumption as before this rewrite — the final BRD names three tabs
// without enumerating every status; a declined booking isn't "active" or
// "past-and-fulfilled" either) — TERMINAL_STATUSES already groups
// Declined/Cancelled/Completed together, so "past" (Completed only) is
// carved out explicitly and the rest of TERMINAL_STATUSES becomes
// "cancelled". "Confirmed" (post-acceptance, pre-completion) is added onto
// PRE_ACCEPTANCE_STATUSES for "active" — an ongoing, non-terminal booking.
const STATUS_BY_TAB = {
  active: [...PRE_ACCEPTANCE_STATUSES, "Confirmed"],
  past: ["Completed"],
  cancelled: TERMINAL_STATUSES.filter((s) => s !== "Completed"),
};

// Tab filters. Status alone left finished events in Active, so the event date
// decides too: a Confirmed booking whose event day has passed reads as
// Completed (the scheduler's auto-complete only catches up after payment /
// teardown), and a booking nobody answered before its event day passed reads
// as Cancelled — it can no longer happen.
const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};
const tabFilter = (tab, today = startOfToday()) => {
  const preAcceptance = PRE_ACCEPTANCE_STATUSES;
  const terminalCancelled = STATUS_BY_TAB.cancelled;
  if (tab === "past") {
    return { $or: [{ status: "Completed" }, { status: "Confirmed", eventDate: { $lt: today } }] };
  }
  if (tab === "cancelled") {
    return { $or: [{ status: { $in: terminalCancelled } }, { status: { $in: preAcceptance }, eventDate: { $lt: today } }] };
  }
  return {
    $or: [
      { status: { $in: preAcceptance }, eventDate: { $not: { $lt: today } } },
      { status: "Confirmed", eventDate: { $not: { $lt: today } } },
    ],
  };
};

// changeRequests/customizeRequests are included so the customer's booking
// timeline can tell "the vendor said yes" from "the vendor said yes but
// hasn't decided the changes I asked for" — the confirmation step must not
// read as complete while either list still holds a Pending entry. Both are
// the customer's own requests plus the vendor's decision on each, so
// nothing vendor-private is exposed by carrying them here.
const BOOKING_LIST_FIELDS =
  "bookingId vendorId packageId eventType eventDate location packageSnapshot paymentType status " +
  "totalAmount convenienceFee totalReceived createdAt changeRequests customizeRequests confirmedAt proposalResponse " +
  "proposalVersion cancelledBy";

/**
 * Fill the defaults .lean() skips on the negotiation fields. Requests stored
 * before `status` existed read as Pending everywhere else — the vendor sees
 * them through a hydrated document, and acceptProposal checks them the same
 * way — so the customer must see them Pending too, or Review Proposal offers
 * an Accept the server then refuses.
 */
function withNegotiationDefaults(booking) {
  const pending = (request) => ({ ...request, status: request.status || "Pending" });
  return {
    ...booking,
    changeRequests: (booking.changeRequests || []).map(pending),
    customizeRequests: (booking.customizeRequests || []).map(pending),
    proposalVersion: booking.proposalVersion || 0,
  };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Shared by getBookingDetail (Step 21) and cancelBooking (Step 23) — fetched
// LIVE from the package's CURRENT policy fields, not a locked snapshot (see
// the "FLAGGED" note on this in getBookingDetail below for why).
async function getLiveCancellationPolicy(packageId) {
  const pkg = await Package.findById(packageId)
    .select("step3_policiesAndCharges.cancellationPolicy step3_policiesAndCharges.lastMinutePolicy step3_policiesAndCharges.generalPolicies")
    .lean();
  return {
    cancellationPolicy: pkg?.step3_policiesAndCharges?.cancellationPolicy || null,
    lastMinutePolicy: pkg?.step3_policiesAndCharges?.lastMinutePolicy || null,
    generalPolicies: pkg?.step3_policiesAndCharges?.generalPolicies || [],
    note: pkg
      ? "Live policy from the vendor's current package settings — not a locked snapshot from when this booking was made."
      : "The original package could not be found — no policy available.",
  };
}

// Same dual-lookup convention used throughout this file/the vendor's own
// getBookingById — accepts either the human-readable bookingId ("EVT...")
// or the MongoDB _id.
export function bookingLookupQuery(bookingIdParam, customerId) {
  const query = { customerId };
  if (bookingIdParam.startsWith("EVT")) {
    query.bookingId = bookingIdParam;
  } else if (mongoose.Types.ObjectId.isValid(bookingIdParam)) {
    query._id = bookingIdParam;
  } else {
    return null;
  }
  return query;
}

/**
 * @desc List the logged-in customer's bookings for one tab, with search,
 * sort, and pagination — plus counts for all three tabs together so the
 * frontend can render tab badges without three separate calls.
 */
export const getBookings = async (req, res) => {
  try {
    const { tab, q, sort, page, limit } = req.query;
    const customerId = String(req.customer._id);

    const today = startOfToday();
    const query = { customerId, ...tabFilter(tab, today) };

    if (q) {
      const rx = { $regex: escapeRegex(q), $options: "i" };
      // Matches on pocName, not businessName: businessName must never reach
      // the customer side (see publicFields.js), and pocName is the vendor
      // name these cards actually display, so searching it is what a
      // customer typing a vendor's name here expects to hit.
      //
      // Both `id` and `_id` are collected because Booking.vendorId is a
      // String field that in practice holds EITHER the business-id string
      // ("VEN...") or a stringified _id depending on when the row was
      // written — matching only one of them silently returns no results
      // rather than erroring, which is how this went unnoticed.
      const matchingVendors = await Vendor.find({ pocName: rx }).select("_id id").lean();
      const matchingVendorKeys = matchingVendors.flatMap((v) => [v.id, String(v._id)]).filter(Boolean);
      // $and: the tab filter above already uses $or.
      query.$and = [{ $or: [{ bookingId: rx }, { eventType: rx }, { vendorId: { $in: matchingVendorKeys } }] }];
    }

    const sortMap = {
      newest: { createdAt: -1 },
      eventDate_asc: { eventDate: 1 },
      eventDate_desc: { eventDate: -1 },
      amount_desc: { totalAmount: -1 },
    };

    const [bookings, total, activeCount, pastCount, cancelledCount] = await Promise.all([
      Booking.find(query)
        .select(BOOKING_LIST_FIELDS)
        .sort(sortMap[sort] || sortMap.newest)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Booking.countDocuments(query),
      // Counts ignore the search filter on purpose — tab badges reflect
      // the customer's WHOLE booking list, not the current search result.
      Booking.countDocuments({ customerId, ...tabFilter("active", today) }),
      Booking.countDocuments({ customerId, ...tabFilter("past", today) }),
      Booking.countDocuments({ customerId, ...tabFilter("cancelled", today) }),
    ]);

    const tabCounts = { active: activeCount, past: pastCount, cancelled: cancelledCount };

    // Vendors are resolved here rather than via .populate() — Booking.vendorId
    // is `type: String, ref: "Vendor"` but holds the Vendor's business-id
    // string ("VEN...") for real data, not their Mongo _id, so populating it
    // throws a CastError under .lean() and 500s this whole endpoint as soon
    // as the customer has any booking at all. resolveVendorForPackage is the
    // codebase's existing fallback for exactly this mismatch (see its own
    // write-up) and is what every other customer-facing vendor read already
    // goes through. Resolved once per DISTINCT vendor, not once per row, so
    // a page of bookings from one vendor costs one query.
    const uniqueVendorIds = [...new Set(bookings.map((b) => b.vendorId).filter(Boolean).map(String))];
    const vendorsById = new Map(
      (await Promise.all(uniqueVendorIds.map((id) => resolveVendorForPackage(id))))
        .map((vendor, i) => [uniqueVendorIds[i], vendor])
        .filter(([, vendor]) => vendor)
    );

    const enriched = bookings.map((b) => ({
      ...withNegotiationDefaults(b),
      // Same shape .populate() produced — the resolved vendor object in
      // place of the raw id, or null when no vendor can be found (a
      // missing vendor must not 500 the list).
      vendorId: vendorsById.get(String(b.vendorId)) || null,
      // Same basis as the booking detail: the total includes the service fee.
      grandTotal: round2((b.totalAmount || 0) + (b.convenienceFee || 0)),
      amountDue: Math.max(0, round2((b.totalAmount || 0) + (b.convenienceFee || 0) - (b.totalReceived || 0))),
    }));

    return res.status(200).json({
      status: "SUCCESS",
      count: enriched.length,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      counts: tabCounts,
      bookings: enriched,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch bookings", error: error.message });
  }
};

/**
 * Everything the customer's booking detail shows for one booking, from its
 * stored (lean) document. Shared by GET /:bookingId and GET /:bookingId/group
 * so both return the identical shape.
 */
async function buildBookingDetail(stored) {
  const booking = withNegotiationDefaults(stored);
  // Event-day extra charges, as the customer sees them: no audit trail,
  // admin notes or actor ids (extraChargeService.customerChargeView).
  booking.extraCharges = (stored.extraCharges || []).map((c) => customerChargeView(stored, c));

  // Same vendorId String/ObjectId mismatch as getBookings above — .populate()
  // here 500s every booking detail page whose vendorId holds a "VEN..."
  // business-id string. Resolved through the shared fallback instead,
  // assigned back onto the same field so the response shape is unchanged.
  booking.vendorId = (await resolveVendorForPackage(booking.vendorId)) || null;

  // Price breakdown — REWRITTEN 2026-08-27: Booking.js's ChargeSchema/
  // charges[] is gone vendor-side (prod merge), replaced by a `pricing`
  // object (cumulative additions/deductions + a tax rate). Reuses the
  // vendor's own utils/pricingBreakdown.js (withPricingBreakdown) rather
  // than re-deriving the math here, then reshapes it into the SAME
  // response fields this endpoint already returned (charges[]/subtotal/
  // taxAmount/discountAmount/...) so nothing downstream of this response
  // needs to change. A synthesized charges[] display array is built from
  // the breakdown's rows purely for that shape compatibility — it is
  // never stored, just rendered here.
  const { pricingBreakdown } = withPricingBreakdown(booking);
  const discountRow = pricingBreakdown.deductions.find((d) => d.key === "discountAllowed");
  const charges = [
    { label: booking.packageSnapshot?.name || "Package", amount: pricingBreakdown.originalPackagePrice, type: "Base" },
    ...pricingBreakdown.additions.map((a) => ({ label: a.label, amount: a.amount, type: "Fee" })),
    ...pricingBreakdown.deductions.filter((d) => d.key !== "discountAllowed").map((d) => ({ label: d.label, amount: d.amount, type: "Fee" })),
    // Only show a tax row when GST actually applies (the vendor set a
    // rate) — no "Taxes (0% GST): ₹0" clutter on a GST-free package. Same
    // as invoiceService.js's own `if (invoice.taxAmount)` guard.
    ...(pricingBreakdown.tax.amount ? [{ label: pricingBreakdown.tax.label, amount: pricingBreakdown.tax.amount, type: "Tax" }] : []),
  ];
  // Convenience fee (platform fee) — a real amount frozen onto the
  // Booking at creation (from the checkout quote). It is NOT folded
  // into booking.totalAmount (which is the per-line package+addons+GST
  // figure, matching paymentMilestones); it's a separate line, so
  // grandTotal below is the true "what the customer owes in full". null
  // when the checkout quote couldn't compute one.
  const convenienceFee = booking.convenienceFee ?? null;
  const grandTotal = round2((booking.totalAmount || 0) + (convenienceFee || 0));

  const priceBreakdown = {
    charges,
    subtotal: pricingBreakdown.subtotal,
    taxAmount: pricingBreakdown.tax.amount,
    discountAmount: discountRow ? Math.abs(discountRow.amount) : 0,
    convenienceFee,
    convenienceFeeBreakdown: booking.convenienceFeeBreakdown ?? null,
    totalAmount: booking.totalAmount,
    grandTotal,
    totalReceived: booking.totalReceived,
    amountDue: Math.max(0, grandTotal - (booking.totalReceived || 0)),
  };

  // Payment timeline — Booking.paymentMilestones already carries
  // status/receivedDate per milestone (Step 19); just ordered
  // chronologically for display (nulls — a non-numeric vendor dueDays
  // label, see Step 14 — sort last rather than first).
  const paymentTimeline = [...(booking.paymentMilestones || [])].sort((a, b) => {
    if (!a.dueDate) return 1;
    if (!b.dueDate) return -1;
    return new Date(a.dueDate) - new Date(b.dueDate);
  });

  // Cancellation policy — fetched LIVE from the current Package, not a
  // locked snapshot (Booking.packageSnapshot doesn't capture policy
  // fields — only Step 19's original scope of name/price/image/
  // vendorType/variantType). FLAGGED: if the vendor edits their policy
  // after this booking was made, this shows the CURRENT policy, not
  // necessarily what applied when the customer actually booked. Not
  // retrofitted into Step 19 without confirming that's wanted — a real,
  // known limitation, not silently glossed over.
  const cancellationPolicy = await getLiveCancellationPolicy(booking.packageId);

  // EM contact — genuinely blocked, not guessed at. See info.txt PART 5
  // Flag #2: no EM/Admin model or em_owner-style field exists anywhere
  // in this codebase (Booking.js has no such field), and whether an
  // EM/Admin portal already exists elsewhere is still an open question.
  const emContact = {
    available: false,
    note: "No EM/Admin system exists in this codebase yet (see info.txt PART 5 Flag #2) — nothing real to surface here rather than a fabricated contact.",
  };

  return {
    booking,
    priceBreakdown,
    // The keyed rows behind charges[] above (originalPackagePrice,
    // itemsAdded/addonsAdded, itemsRemoved/addonsRemoved, discountAllowed,
    // tax) — the Review Proposal screen labels each one individually,
    // which the flattened charges[] can't express.
    pricingBreakdown,
    paymentTimeline,
    cancellationPolicy,
    emContact,
  };
}

/**
 * @desc Expanded booking detail — Phase 5 Step 21. Ownership-scoped (a
 * booking that exists but belongs to another customer 404s, same as
 * everywhere else in this codebase — never leaks existence). Accepts
 * either the human-readable bookingId ("EVT...") or the MongoDB _id, same
 * dual-lookup convention as the vendor's own getBookingById
 * (bookingController.js).
 */
export const getBookingDetail = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const query = bookingLookupQuery(bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const stored = await Booking.findOne(query).lean();
    if (!stored) return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    const detail = await buildBookingDetail(stored);
    return res.status(200).json({ status: "SUCCESS", ...detail });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch booking detail", error: error.message });
  }
};

// One event can't sensibly hold more vendors than this; it also caps the
// work of one request (each booking's detail reads its package's policy).
const MAX_GROUP_BOOKINGS = 50;

/**
 * @desc Every booking in the opened booking's event group (see
 * Booking.eventGroupId / eventGroupFilter), each in the same shape as
 * GET /:bookingId — what the Booking Details page renders as one event.
 * The opened booking is always included and listed first; the rest follow
 * by event date then creation. Ownership-scoped like every route here.
 * @route GET /api/customer/bookings/:bookingId/group
 */
export const getBookingGroup = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const focal = await Booking.findOne(query).lean();
    if (!focal) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    const siblings = await Booking.find({
      ...eventGroupFilter(focal),
      // eventGroupFilter scopes by the focal booking's own customerId, which
      // the lookup above already proved is this customer — restated anyway
      // so a future change to the filter can never widen this endpoint.
      customerId: req.customer._id,
      _id: { $ne: focal._id },
    })
      .sort({ eventDate: 1, createdAt: 1 })
      .limit(MAX_GROUP_BOOKINGS - 1)
      .lean();

    const bookings = await Promise.all([focal, ...siblings].map(buildBookingDetail));
    return res.status(200).json({
      status: "SUCCESS",
      eventGroupId: focal.eventGroupId ?? null,
      focalBookingId: focal.bookingId,
      bookings,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch this event's bookings", error: error.message });
  }
};

/**
 * @desc Phase 5 Step 23 — cancel-booking endpoint, scoped to what's
 * actually decided/possible today (see info.txt for the full writeup of
 * what was explicitly deferred and why, confirmed with the user before
 * building this):
 *
 * - Refund ESTIMATE only, not a policy-computed amount: the only stored
 *   cancellation policy (Package.step3_policiesAndCharges.cancellationPolicy,
 *   models/schemas/policySchema.js) is a vendor-picked template/uploaded
 *   document/written text — files[]/writtenText/templateId, no structured
 *   percentage-by-tier field — so there is no safe way to compute a real
 *   refund number off it without inventing a parsing rule nobody specified.
 *   The estimate returned is simply totalReceived (everything paid so
 *   far), shown alongside the raw policy object and an explicit disclaimer
 *   that the real amount is subject to that policy, not derived from it.
 * - NO real refund is executed here — no Cashfree refund API call. This
 *   only marks the Booking Cancelled and reports what would be owed back;
 *   actually returning money needs a confirmed policy AND a process to
 *   apply it, neither of which exists yet (also ties into PART 5 Flag #2 —
 *   no EM/Admin/finance system this backend could hand the refund off to).
 * - NO vendor/admin notification: no email/SMS/notification system exists
 *   anywhere in this codebase to notify anyone through. Logged server-side
 *   only (console.warn) so it's visible in logs, not silently dropped, but
 *   not a real notification.
 */
export const cancelBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const query = bookingLookupQuery(bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    // TERMINAL_STATUSES imported from Booking.js — reused rather than
    // hardcoded so this stays correct if that enum changes again (it
    // already did once, 2026-08-27 prod merge: Pending/Accepted/Declined/
    // Cancelled/Completed -> the current NewBooking/Viewed/InDiscussion/
    // Confirmed/Declined/Cancelled/Completed).
    if (TERMINAL_STATUSES.includes(booking.status)) {
      return res.status(409).json({
        status: "FAILED",
        message: `This booking is already ${booking.status.toLowerCase()} — it cannot be cancelled`,
      });
    }

    const cancellationPolicy = await getLiveCancellationPolicy(booking.packageId);
    const usesV2Policy = Boolean(booking.acceptedRevisions?.length || booking.packageSnapshot?.policyProfile?.fmsClass);

    let refundEstimate;
    let terms;
    let v2Cancellation = null;
    const affectedLineIds = Array.isArray(req.body?.affectedLineIds) ? req.body.affectedLineIds : null;

    if (usesV2Policy) {
      const { result } = await previewBookingCancellation(booking, {
        initiator: "CUSTOMER",
        actualOwner: "CUSTOMER",
        affectedLineIds,
      });
      v2Cancellation = result;
      const rev = booking.acceptedRevisions?.[booking.acceptedRevisions.length - 1];
      const activeLines = (rev?.lines || []).filter((l) => l.active !== false);
      const isPartialKeepActive =
        affectedLineIds && affectedLineIds.length > 0 && affectedLineIds.length < activeLines.length;

      if (isPartialKeepActive) {
        // Remove cancelled lines into a new revision while leaving remaining scope active
        const nextRevNum = (booking.currentRevisionNumber || 1) + 1;
        const nextLines = activeLines.filter((l) => !affectedLineIds.includes(String(l.lineId)));
        const nextServiceTotal = round2(nextLines.reduce((s, l) => s + (l.value || 0), 0));
        booking.acceptedRevisions.push({
          revisionNumber: nextRevNum,
          source: "PARTIAL_CANCEL",
          lines: nextLines,
          vendorServiceTotal: nextServiceTotal,
          baseServiceFeeSnapshot: rev.baseServiceFeeSnapshot,
          acceptedLmcModifierCumulative: rev.acceptedLmcModifierCumulative,
          totalAmountSnapshot: round2(nextServiceTotal + (rev.baseServiceFeeSnapshot || 0)),
          acceptedAt: new Date(),
          acceptedBy: "CUSTOMER",
        });
        booking.currentRevisionNumber = nextRevNum;
        booking.totalAmount = nextServiceTotal;
        await recordCancellationLedgers(booking, result, String(req.customer._id));
        await booking.save();
        return res.status(200).json({
          status: "SUCCESS",
          message: "Selected scope items cancelled; remaining booking scope stays active",
          bookingId: booking.bookingId,
          bookingStatus: booking.status,
          partial: true,
          cancellationRecord: booking.cancellationRecord,
          refund: booking.refund,
          v2Cancellation,
        });
      }

      await recordCancellationLedgers(booking, result, String(req.customer._id));
      refundEstimate = {
        amount: result.customerSettlement.totalRefund,
        serviceReceivable: result.customerSettlement.serviceReceivable,
        note: "Calculated from V2 cancellation policy (F/M/S x Rebookability Zone & verified Commitment Floor).",
      };
    } else {
      // Legacy pre-V2 booking fallback
      terms = cancellationTerms(booking, cancellationPolicy.cancellationPolicy);
      if (!terms.canSelfCancel) {
        return res.status(409).json({
          status: "FAILED",
          message: "Online cancellation has closed for this booking. Please contact your Event Manager.",
        });
      }
      refundEstimate = {
        amount: terms.refund,
        note: terms.teamDecides
          ? "The team confirms the refund under the package's cancellation policy."
          : "From the package's cancellation policy. Refunds are processed by the team.",
      };
      booking.refund = {
        paid: terms.paid,
        amount: terms.refund,
        charges: terms.charges,
        policy: terms.policy,
        status: terms.teamDecides ? "team_review" : terms.refund > 0 ? "pending" : "none",
      };
    }

    booking.status = "Cancelled";
    booking.cancelledAt = new Date();
    booking.cancelledBy = "Customer";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
    booking.cancellationReason = reason || null;
    await booking.save();

    try {
      await releaseSlotIfUnused(booking.packageId, booking.eventDate, { excludeBookingId: booking._id });
    } catch (err) {
      console.error(`[cancelBooking] Failed to release slot for package ${booking.packageId}:`, err.message);
    }

    notifyBookingCancelled(booking).catch((err) =>
      console.error(`[cancelBooking] Slack notify failed for ${booking.bookingId}:`, err.message)
    );
    resolveVendorActions(booking.vendorId, booking.bookingId).then(() =>
      notifyVendor("booking.cancelledByCustomer", contextFromDeal(booking))
    );
    customerWhatsApp.bookingCancelled(booking);
    console.info(
      `[cancelBooking] Booking ${booking.bookingId} (vendor ${booking.vendorId}) cancelled by customer ${req.customer._id}. ` +
        `Refund estimate: ${refundEstimate.amount}.`
    );

    return res.status(200).json({
      status: "SUCCESS",
      message: "Booking cancelled",
      bookingId: booking.bookingId,
      bookingStatus: booking.status,
      refundEstimate,
      refund: booking.refund,
      cancellationPolicy,
      ...(v2Cancellation ? { v2Cancellation, cancellationRecord: booking.cancellationRecord } : {}),
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to cancel booking", error: error.message });
  }
};

/**
 * @desc What cancelling would cost right now, without cancelling: the
 * refund from the package's cancellation template, the free-cancellation
 * (and free-change) cut-off, and whether it can still be cancelled online.
 * @route GET /api/customer/bookings/:bookingId/cancellation-preview
 */
export const getCancellationPreview = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });
    const booking = await Booking.findOne(query).lean();
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    const cancellationPolicy = await getLiveCancellationPolicy(booking.packageId);
    const terms = cancellationTerms(booking, cancellationPolicy.cancellationPolicy);
    let v2Preview = null;
    if (booking.acceptedRevisions?.length || booking.packageSnapshot?.policyProfile?.fmsClass) {
      const affectedLineIds = req.query?.affectedLineIds
        ? String(req.query.affectedLineIds).split(",").map((s) => s.trim()).filter(Boolean)
        : null;
      const { result } = await previewBookingCancellation(booking, {
        initiator: "CUSTOMER",
        actualOwner: "CUSTOMER",
        affectedLineIds,
      });
      v2Preview = result;
    }
    return res.status(200).json({
      status: "SUCCESS",
      bookingId: booking.bookingId,
      cancellable: !TERMINAL_STATUSES.includes(booking.status) && (v2Preview ? true : terms.canSelfCancel),
      terms,
      v2Preview,
      refund: booking.refund ?? null,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to load cancellation terms", error: error.message });
  }
};

/**
 * @desc Phase 5 Step 24 — invoice PDF download for a booking. ONE INVOICE
 * PER BOOKING (per vendor), confirmed with the user first — see Invoice.js
 * for why (open BRD question #6 on invoice consolidation, and no
 * cross-Booking groupId exists yet to build a consolidated one on top of).
 * Requires at least some payment received (totalReceived > 0) — an
 * invoice for money never actually paid isn't a real invoice, just a
 * pending quote (which the checkout session's own priceBreakdown already
 * covers). Idempotent: the FIRST call for a booking creates and freezes
 * the Invoice snapshot; every later call re-renders the SAME stored
 * snapshot to PDF rather than creating a new one or reflecting since-made
 * payments — see invoiceService.js's own comment on why re-issuing isn't
 * automatic.
 */
/**
 * POST /api/customer/bookings/:bookingId/issues — the customer raises an
 * issue about their event. Same rules as the vendor's: a Confirmed or
 * Completed booking, until its issue window closes.
 */
export const raiseIssue = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    const result = raiseBookingIssue(booking, req.body ?? {}, "Customer");
    if (result.error) {
      return res.status(result.code).json({ status: "FAILED", message: result.error });
    }
    await booking.save();

    notifyVendor("support.issueReported", {
      ...contextFromDeal(booking),
      // The customer's own words; the category ("Items") reads badly alone.
      issueText: result.issue?.description?.replace(/[.\s]+$/, "").slice(0, 120) || null,
    });

    return res.status(201).json({ status: "SUCCESS", message: "Issue raised", issue: result.issue });
  } catch (error) {
    console.error("[customerBooking.raiseIssue]", error);
    return res.status(500).json({ status: "ERROR", message: "Failed to raise issue" });
  }
};

export const getInvoicePdf = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const query = bookingLookupQuery(bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    if (!booking.totalReceived || booking.totalReceived <= 0) {
      return res.status(400).json({ status: "FAILED", message: "No payment has been received for this booking yet — nothing to invoice" });
    }

    // pocName, not businessName — the customer-facing invoice must show the
    // vendor's real name, never their business name (2026-09-14). vendorId
    // holds a "VEN…" id or an _id; findById alone threw on the former.
    const vendor = await resolveVendorForPackage(booking.vendorId, "pocName city");

    // Fully paid: the FINAL invoice (package, extra charges, service fee,
    // every payment). Before that, the provisional one, as before.
    if (isFullyPaid(booking)) {
      const final = await getOrCreateFinalInvoice(booking, vendor);
      const pdf = await renderFinalInvoicePdf(final);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="invoice-${final.invoiceNumber}.pdf"`);
      return res.status(200).send(pdf);
    }

    const invoice = await getOrCreateInvoiceForBooking(booking, vendor);
    const pdfBuffer = await renderInvoicePdf(invoice, booking);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="invoice-${invoice.invoiceNumber}.pdf"`);
    return res.status(200).send(pdfBuffer);
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to generate invoice", error: error.message });
  }
};


// Every request on the booking, both lists — the vendor's proposal is their
// decision on all of them.
function allRequestsOf(booking) {
  return [...(booking.changeRequests || []), ...(booking.customizeRequests || [])];
}

/**
 * Whether the vendor's capacity for this booking's slot is already used up by
 * other bookings holding a date — the same count computeAvailability makes at
 * checkout (overlapping slots vs bookingCapacity.simultaneousBookings). A
 * booking without a stored slot only conflicts with other slot-less ones.
 */
async function slotTaken(booking) {
  const pkg = await Package.findById(booking.packageId).select("bookingCapacity").lean();
  const capacity = pkg?.bookingCapacity?.simultaneousBookings ?? 1;
  const { start, end } = utcDayRange(booking.eventDate);
  const sameDay = await Booking.find({
    _id: { $ne: booking._id },
    vendorId: booking.vendorId,
    eventDate: { $gte: start, $lt: end },
    ...slotOccupyingFilter(),
  })
    .select("startTime endTime")
    .lean();
  const mine = parseSlotRange(booking.startTime, booking.endTime);
  const overlapping = sameDay.filter((other) => {
    const theirs = parseSlotRange(other.startTime, other.endTime);
    if (!mine || !theirs) return !mine && !theirs;
    return theirs.s < mine.e && theirs.e > mine.s;
  }).length;
  return overlapping >= capacity;
}

/**
 * POST /api/customer/bookings/:bookingId/proposal/accept — the customer
 * accepts the vendor's decisions on their requests (Review Proposal →
 * "Accept Proposal"). Only once every request has an answer: accepting a
 * proposal the vendor is still writing would lock in nothing.
 */
export const acceptProposal = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    if (TERMINAL_STATUSES.includes(booking.status)) {
      return res.status(409).json({
        status: "FAILED",
        message: `This booking is ${booking.status.toLowerCase()} — there is no proposal to accept`,
      });
    }

    const requests = allRequestsOf(booking);
    if (requests.length === 0) {
      return res.status(409).json({ status: "FAILED", message: "This booking has no requests to review" });
    }
    if (requests.some((request) => request.status === "Pending")) {
      return res.status(409).json({
        status: "FAILED",
        message: "The vendor hasn't answered every request yet — there is no proposal to accept",
      });
    }

    // The customer must be accepting the proposal they were shown. The
    // vendor may have changed it since the page loaded; accepting then would
    // lock in terms the customer never saw. Older clients send no version.
    const shownVersion = req.body?.proposalVersion;
    if (shownVersion !== undefined && shownVersion !== null && Number(shownVersion) !== (booking.proposalVersion || 0)) {
      return res.status(409).json({
        status: "FAILED",
        code: "PROPOSAL_CHANGED",
        message: "The vendor has updated this proposal since you opened it. Please review the latest version.",
      });
    }

    // Accepting records the customer's agreement; the vendor then confirms
    // (or declines) the booking from their app — PUT /api/bookings/:id/accept
    // allows it once the proposal is Accepted. Only a booking that was
    // already confirmed and reopened by follow-up requests is confirmed
    // again here: its date was locked, so there is no new decision to make.
    const reconfirming = PRE_ACCEPTANCE_STATUSES.includes(booking.status) && Boolean(booking.confirmedAt);
    // A proposal for a slot that has since gone can never be confirmed, so
    // it is refused here rather than left for the vendor to trip over.
    if (!booking.confirmedAt && (await slotTaken(booking))) {
      return res.status(409).json({
        status: "FAILED",
        code: "SLOT_TAKEN",
        message: "The vendor is already booked for this date and time. Please contact support to pick another slot.",
      });
    }

    const now = new Date();
    booking.proposalResponse = { status: "Accepted", respondedAt: now };
    booking.lastCustomerActivityAt = now;
    if (reconfirming) booking.status = "Confirmed";
    await booking.save();

    if (reconfirming) {
      // Best-effort, like the cancel path's release: the acceptance itself
      // already succeeded.
      try {
        await syncPackageBooked(booking.packageId, booking.eventDate);
      } catch (err) {
        console.error(`[acceptProposal] Failed to mark slot booked for package ${booking.packageId}:`, err.message);
      }
    }

    // The proposal they were answering is settled; the new row says what's
    // next (confirm, or nothing when it re-confirmed itself).
    resolveVendorActions(booking.vendorId, booking.bookingId, [
      "booking.changesRequested",
      "booking.customisationRequested",
    ]).then(() =>
      notifyVendor("booking.proposalAccepted", { ...contextFromDeal(booking), reconfirmed: reconfirming })
    );
    // A confirmed booking's revised terms are now agreed by both sides;
    // otherwise the approval is with the vendor to confirm.
    if (reconfirming) customerWhatsApp.bookingModificationConfirmed(booking);
    else customerWhatsApp.proposalApproved(booking);

    return res.status(200).json({
      status: "SUCCESS",
      message: reconfirming
        ? "Proposal accepted — your booking is confirmed"
        : "Proposal accepted — waiting for the vendor to confirm",
      proposalResponse: booking.proposalResponse,
      bookingStatus: booking.status,
      booking: withPricingBreakdown(booking),
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to accept proposal", error: error.message });
  }
};

/**
 * POST /api/customer/bookings/:bookingId/customize-requests — follow-up
 * "Customize items" requests sent from Review Proposal → "Still Needs
 * Changes". Appended as Pending onto the same customizeRequests list the
 * checkout carried over, so the vendor decides them exactly like the first
 * round (PUT /api/bookings/:bookingId). The earlier decisions stay as they
 * are; only the customer's answer moves to "ChangesRequested".
 */
export const addCustomizeRequests = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    if (TERMINAL_STATUSES.includes(booking.status)) {
      return res.status(409).json({
        status: "FAILED",
        message: `This booking is ${booking.status.toLowerCase()} — it can't take new requests`,
      });
    }
    if (eventDayStarted(booking)) {
      return res.status(409).json({
        status: "FAILED",
        code: "EVENT_DAY_STARTED",
        message: "Your event day has started, so the package can't be changed now. Send the vendor a day request instead.",
      });
    }

    const now = new Date();
    for (const request of req.body.requests) {
      booking.customizeRequests.push({ ...request, status: "Pending", requestedAt: now });
    }
    booking.proposalResponse = { status: "ChangesRequested", respondedAt: now };
    booking.lastCustomerActivityAt = now;
    // New requests reopen negotiation: the booking is back in discussion
    // until the customer accepts the vendor's answer. A confirmed booking
    // keeps confirmedAt — and its date (see slotOccupyingFilter).
    booking.status = "InDiscussion";
    await booking.save();

    // On a booking the vendor already confirmed this is a customisation of
    // a done deal, not part of the original negotiation — its own alert.
    notifyVendor(booking.confirmedAt ? "booking.customisationRequested" : "booking.changesRequested", {
      ...contextFromDeal(booking),
      requestCount: req.body.requests.length,
    });
    customerWhatsApp.customisationReceived(booking, booking.customizeRequests.slice(-req.body.requests.length));

    return res.status(201).json({
      status: "SUCCESS",
      message: `${req.body.requests.length} request(s) sent to the vendor`,
      customizeRequests: booking.customizeRequests,
      proposalResponse: booking.proposalResponse,
      bookingStatus: booking.status,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to send requests", error: error.message });
  }
};

// Cap on day requests per booking — far above any real event day, there only
// so a stuck client can't grow the booking document without bound.
const MAX_DAY_REQUESTS = 50;

/**
 * POST /api/customer/bookings/:bookingId/day-requests — the customer asks
 * for a change on the event day ("move the stage left"). Lands Pending; the
 * vendor answers it from the app (POST /api/bookings/:bookingId/event-day/
 * day-requests/:requestId/update). Same booking guards as the vendor's
 * event-day actions: Confirmed (400 otherwise) and on its event day (409).
 */
export const addDayRequest = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });

    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    if (booking.status !== "Confirmed") {
      return res.status(400).json({
        status: "FAILED",
        message: `Day requests are only available on a confirmed booking (this one is ${booking.status.toLowerCase()})`,
      });
    }
    const now = new Date();
    if (!isEventDay(booking, now)) {
      return res.status(409).json({ status: "FAILED", message: "Requests can only be sent on the event day" });
    }
    if (booking.dayRequests.length >= MAX_DAY_REQUESTS) {
      return res.status(409).json({ status: "FAILED", message: "This booking has reached its limit of day requests" });
    }

    booking.dayRequests.push({ text: req.body.text, addedAt: now, status: "Pending" });
    booking.lastCustomerActivityAt = now;
    await booking.save();

    notifyVendor("eventDay.dayRequest", {
      ...contextFromDeal(booking),
      requestText: req.body.text,
    });

    return res.status(201).json({
      status: "SUCCESS",
      message: "Request sent to the vendor",
      dayRequest: booking.dayRequests[booking.dayRequests.length - 1],
      dayRequests: booking.dayRequests,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to send request", error: error.message });
  }
};

/**
 * @desc Customer LMC preview — exposes ONLY the consolidated Eventory Service Fee
 *       and revised total (never reveals internal "LMC convenience fee" line item).
 * @route POST /api/customer/bookings/:bookingId/lmc/preview
 */
export const previewCustomerLmc = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });
    const booking = await Booking.findOne(query).lean();
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    const rules = await getActiveRules();
    const rev = getLatestAcceptedRevision(booking, rules);
    const profile = resolveBookingPolicyProfile(booking, rules);
    const siblingCount = booking.orderGroupId
      ? await Booking.countDocuments({
          orderGroupId: booking.orderGroupId,
          _id: { $ne: booking._id },
          status: { $nin: ["Cancelled", "Declined"] },
        })
      : 0;

    const evaluation = evaluateLmc(
      {
        ...(req.body?.primitives || {}),
        linkedSiblingServicesImpactedCount:
          req.body?.primitives?.linkedSiblingServicesImpactedCount ?? (req.body?.primitives?.affectsSiblingServices ? siblingCount : 0),
        eventAt: booking.eventDate,
        requestedBy: "CUSTOMER",
        serviceProfileKey: profile.serviceProfileKey,
        vendorType: profile.vendorType,
        freeChangeWindowDays: profile.freeChangeWindowDays,
        lmcAffectedValue: req.body?.lmcAffectedValue || 0,
        existingBaseServiceFee: rev.baseServiceFeeSnapshot + rev.acceptedLmcModifierCumulative,
      },
      rules
    );

    const deltaServiceAmount = Number(req.body?.deltaServiceAmount || 0);
    const currentVendorTotal = rev.vendorServiceTotal ?? booking.totalAmount ?? 0;
    const revisedVendorTotal = round2(Math.max(0, currentVendorTotal + deltaServiceAmount));

    return res.status(200).json({
      status: "SUCCESS",
      bookingId: booking.bookingId,
      freeChangeWindow: evaluation.freeChangeWindow.waivedByFreeWindow,
      classificationLabel: evaluation.classification.label,
      consolidatedServiceFee: evaluation.customerPresentation.consolidatedServiceFee,
      revisedServiceTotal: revisedVendorTotal,
      revisedGrandTotal: round2(revisedVendorTotal + evaluation.customerPresentation.consolidatedServiceFee),
      requiresExplicitAcceptance: true,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to preview change", error: error.message });
  }
};

/** @route POST /api/customer/bookings/:bookingId/lmc */
export const submitCustomerLmc = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });
    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    if (TERMINAL_STATUSES.includes(booking.status)) {
      return res.status(409).json({ status: "FAILED", message: "Booking is in a terminal state" });
    }

    const { lmcRequest, evaluation } = await createLmcRequestOnBooking(booking, req.body || {}, "CUSTOMER");
    await booking.save();

    return res.status(201).json({
      status: "SUCCESS",
      message: "Change request logged for confirmation",
      lmcRequest: {
        lmcId: lmcRequest.lmcId,
        summary: lmcRequest.summary,
        status: lmcRequest.status,
        freeChangeWindow: lmcRequest.waivedByFreeWindow,
        consolidatedServiceFee: evaluation.customerPresentation.consolidatedServiceFee,
      },
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to submit change request", error: error.message });
  }
};

/** @route POST /api/customer/bookings/:bookingId/lmc/:lmcId/accept */
export const acceptCustomerLmc = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });
    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    const reqItem = (booking.lmcRequests || []).find((r) => r.lmcId === req.params.lmcId);
    if (!reqItem) return res.status(404).json({ status: "FAILED", message: "Change request not found" });
    if (reqItem.status === "ACCEPTED") {
      return res.status(409).json({ status: "FAILED", message: "This change revision is already accepted" });
    }

    const rules = await getActiveRules();
    const prevRev = getLatestAcceptedRevision(booking, rules);
    const nextRevNum = (booking.currentRevisionNumber || 1) + 1;
    const nextLmcCumulative = round2((prevRev.acceptedLmcModifierCumulative || 0) + (reqItem.internalLmcModifier || 0));
    const revisedLines = Array.isArray(reqItem.affectedLines) && reqItem.affectedLines.length
      ? prevRev.lines.map((l) => {
          const patch = reqItem.affectedLines.find((p) => String(p.lineId) === String(l.lineId));
          return patch ? { ...l.toObject?.() ?? l, ...patch } : l;
        })
      : prevRev.lines;

    const newServiceTotal = round2(revisedLines.reduce((s, l) => s + (l.active === false ? 0 : Number(l.value || 0)), 0));
    const newTotal = round2(newServiceTotal);

    booking.acceptedRevisions.push({
      revisionNumber: nextRevNum,
      source: "LMC_ACCEPTED",
      lmcRequestId: reqItem.lmcId,
      lines: revisedLines,
      vendorServiceTotal: newServiceTotal,
      baseServiceFeeSnapshot: prevRev.baseServiceFeeSnapshot,
      acceptedLmcModifierCumulative: nextLmcCumulative,
      totalAmountSnapshot: round2(newServiceTotal + prevRev.baseServiceFeeSnapshot + nextLmcCumulative),
      acceptedAt: new Date(),
      acceptedBy: "CUSTOMER",
    });
    booking.currentRevisionNumber = nextRevNum;
    booking.totalAmount = newTotal;
    booking.convenienceFee = round2((prevRev.baseServiceFeeSnapshot || 0) + nextLmcCumulative);
    reqItem.status = "ACCEPTED";
    reqItem.customerAcceptedAt = new Date();
    reqItem.resultingRevisionNumber = nextRevNum;

    await booking.save();

    return res.status(200).json({
      status: "SUCCESS",
      message: "Updated booking revision accepted",
      revisionNumber: nextRevNum,
      consolidatedServiceFee: booking.convenienceFee,
      totalAmount: booking.totalAmount,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to accept booking revision", error: error.message });
  }
};
