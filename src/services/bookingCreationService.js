import Booking, { PRE_ACCEPTANCE_STATUSES, istDayRange } from "../models/Booking.js";
import Package from "../models/Package.js";
import CartItem from "../models/CartItem.js";
import { generateISTId } from "../utils/idGenerator.js";
import { round2 } from "../utils/money.js";
import { applyPricingBreakdown } from "../utils/pricingBreakdown.js";
import { recordVendorMilestoneDue } from "./vendorPayoutService.js";
import { contextFromDeal, notifyVendor } from "./vendorNotificationService.js";
import customerWhatsApp from "./customerWhatsAppEvents.js";
import { sendMetaPurchaseEvent } from "./metaCapiService.js";
import { getActiveRules } from "./commercial/ruleSetService.js";
import { initializeBookingPolicyState } from "./policy/bookingPolicyService.js";

/**
 * Turns a paid CheckoutSession into real Booking documents — Phase 4 Step
 * 19, the final step of the checkout/payment phase. One Booking per
 * checkout LINE (each line is already one vendor/package, matching
 * Booking.js's own one-vendor-per-document shape — no restructuring of
 * that vendor-authored model needed).
 *
 * Called from customerPaymentController.js in exactly two places: the
 * webhook handler and the GET status poll's live-recheck fallback, both
 * guarded by Payment.bookingCreated so a webhook retry (or a poll landing
 * right after the webhook already fired) can never create the same
 * booking twice — same idempotent-by-design pattern as the rest of this
 * payment flow. Also called (with a $0 "Free" payment) from the checkout
 * controller's confirm-free endpoint for the "(or no-upfront flow)" case
 * this step's own title calls out.
 *
 * "generateId.js" prefix note: bookingId uses generateISTId("EVTY") —
 * REUSING the vendor-side bookingController.js's own convention
 * (src/utils/idGenerator.js) rather than inventing a new prefix, since
 * Booking.bookingId is a shared field vendor code also reads/matches on
 * (e.g. the "EVT"-prefixed lookup branch in getBookingById).
 */

// REWRITTEN 2026-08-27 — Booking.js was rewritten vendor-side (prod merge):
// paymentMilestones[] no longer has a `type` field at all (the old strict
// 4-value Token/Advanced1/Advanced2/FinalClearance enum is GONE), replaced
// by a free-text `title` — the exact same free-text field
// Package.paymentMilestones.milestones[].title already used. This actually
// REMOVES the old mismatch (no enum to squeeze free text into anymore) and
// the old 4-milestone cap along with it — every configured milestone is now
// tracked, not just the first 4.
function mapMilestonesToBookingSchema(quoteMilestones, tokenAmountPaid, paidAt, assumeFullyPaid = false) {
  // assumeFullyPaid (2026-08-27, off-platform payment confirmation — see
  // confirmOfflineCheckout) — every milestone is trusted as already
  // collected, not just the token: there's no real Cashfree order tracking
  // partial receipt per milestone for an off-platform booking, so the
  // honest thing is "we're told this is fully paid" rather than
  // fabricating which specific milestone the money maps to.
  if (assumeFullyPaid) {
    return quoteMilestones.map((m, i) => ({
      title: m.title || `Milestone ${i + 1}`,
      percentage: m.percentage ?? null,
      amount: m.amount ?? 0,
      dueDate: m.dueDate || null,
      status: "Received",
      receivedDate: paidAt,
    }));
  }

  // The milestone whose amount matches what was actually paid (the Token)
  // is marked Received now; the rest start Pending. Matched by amount
  // rather than assumed-first, same reasoning as before this rewrite.
  const tokenIndex = quoteMilestones.findIndex((m) => Math.abs((m.amount || 0) - tokenAmountPaid) < 0.01);

  if (tokenIndex !== -1 || !(tokenAmountPaid > 0)) {
    return quoteMilestones.map((m, i) => ({
      title: m.title || `Milestone ${i + 1}`,
      percentage: m.percentage ?? null,
      amount: m.amount ?? 0,
      dueDate: m.dueDate || null,
      status: i === tokenIndex ? "Received" : "Pending",
      receivedDate: i === tokenIndex ? paidAt : null,
    }));
  }

  // The token matches no milestone (it comes from the package's own
  // bookingSettings, separate from its milestone plan). It still has to
  // count against the plan, or the customer is asked for the token AND every
  // milestone in full: record it as its own Received milestone and take it
  // off the earliest milestones, dropping any it covers entirely.
  let remaining = round2(tokenAmountPaid);
  const rest = [];
  quoteMilestones.forEach((m, i) => {
    const amount = m.amount ?? 0;
    const covered = Math.min(amount, remaining);
    remaining = round2(remaining - covered);
    const left = round2(amount - covered);
    if (left <= 0 && amount > 0) return;
    rest.push({
      title: m.title || `Milestone ${i + 1}`,
      // A reduced instalment no longer follows the plan's percentage split.
      percentage: covered > 0 ? null : m.percentage ?? null,
      amount: left,
      dueDate: m.dueDate || null,
      status: "Pending",
      receivedDate: null,
    });
  });

  return [
    {
      title: "Token",
      percentage: null,
      amount: round2(tokenAmountPaid),
      dueDate: null,
      status: "Received",
      receivedDate: paidAt,
    },
    ...rest,
  ];
}

/**
 * @desc Creates one Booking per line in a paid CheckoutSession. Idempotent
 * at the CALLER's responsibility (guarded by Payment.bookingCreated) —
 * this function itself does not re-check, so it must only ever be invoked
 * once per Payment.
 *
 * @param {{assumeFullyPaid?: boolean}} [options] - assumeFullyPaid
 * (2026-08-27, off-platform payment confirmation): in-app Cashfree
 * collection is gone for this flow — confirmOfflineCheckout trusts the
 * WHOLE session as paid in full off-platform, not just a token amount.
 * Every line's paymentType becomes "FullPaid" (not "AdvancePaid"/
 * "FreeBooking"), totalReceived is set to the FULL line amount (not just a
 * token), and every milestone is marked Received — see
 * mapMilestonesToBookingSchema's own comment on why.
 */
export async function createBookingsFromCheckoutSession(session, payment, options = {}) {
  const { assumeFullyPaid = false } = options;
  const quoteLines = session.lockedQuote?.lines || [];
  const createdBookingIds = [];
  const activeRules = await getActiveRules();
  const orderGroupId = session.orderGroupId || generateISTId("ORD");
  // For the server-side Meta Purchase sent after the loop: the same grandTotal sum
  // the /booking-success page reports (totalAmount + convenienceFee, per booking).
  let purchaseValue = 0;
  const purchasePackageIds = [];
  // Cart items that became a booking: removed from the cart once the payment is recorded.
  const bookedCartItemIds = [];

  for (const line of session.lines) {
    const quoteLine = quoteLines.find((q) => String(q.lineId) === String(line._id));
    if (!quoteLine || quoteLine.available === false) {
      console.warn(`[bookingCreationService] Skipping line ${line._id} — not present or unavailable in the locked quote.`);
      continue;
    }

    const isFree = quoteLine.token?.paymentType === "Free";
    const tokenAmountForLine = isFree ? 0 : quoteLine.token?.tokenAmount || 0;
    const totalReceivedForLine = assumeFullyPaid ? quoteLine.lineTotalInclGst || 0 : tokenAmountForLine;

    // REWRITTEN 2026-08-27 — Booking.js's ChargeSchema/charges[] is GONE
    // (vendor-side prod rewrite), replaced by a `pricing` object (cumulative
    // additions/deductions + a tax rate, see utils/pricingBreakdown.js's own
    // doc comment: "the vendor prices a negotiation in bulk... not a price
    // per requested item"). Populated from the SAME quote numbers the old
    // charges[] used, just reshaped to fit — addonsTotal/chargeableItemsTotal
    // become itemsAdded/addonsAdded, tax is a RATE now (taxRatePct) rather
    // than a precomputed amount, computed fresh from this by
    // applyPricingBreakdown below (the vendor team's own utility — reused
    // rather than reimplemented, since it already defines exactly how this
    // object is meant to turn into a total).
    const milestones = mapMilestonesToBookingSchema(quoteLine.milestones || [], tokenAmountForLine, payment.paidAt || new Date(), assumeFullyPaid);

    const booking = new Booking({
      bookingId: generateISTId("EVTY"),
      vendorId: line.vendorId,
      packageId: line.packageId,
      // Frozen on the checkout line when it was built (customerCheckoutController
      // buildLine) — the logical package this variant belongs to.
      packageGroupId: line.packageGroupId ? String(line.packageGroupId) : String(line.packageId),
      orderGroupId,
      checkoutSessionId: String(session._id),
      // One checkout = one customer event: every line's booking shares it.
      eventGroupId: String(session._id),
      customerId: session.customerId, // REAL customerId, direct — no phone-matching auto-link needed, this step's own wording
      customer: {
        name: session.contactDetails?.name || "Customer",
        phone: session.contactDetails?.phone || null,
        email: session.contactDetails?.email || null,
      },
      eventType: line.eventDetails?.eventType || null,
      eventDate: line.eventDetails?.date,
      guestRange: { min: line.eventDetails?.guestCount || null, max: line.eventDetails?.guestCount || null },
      location: line.eventDetails?.location || null,
      // Chosen slot ("HH:MM - HH:MM", the `value` from GET
      // /customer/packages/:id/slots) — persisted so the slots endpoint can
      // mark that slot taken for later customers (added 2026-09-19).
      ...(() => {
        const m = String(line.eventDetails?.timeSlot || "").match(/^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/);
        return m ? { startTime: m[1], endTime: m[2] } : {};
      })(),
      packageSnapshot: {
        name: line.packageSnapshot?.name,
        price: line.packageSnapshot?.price,
        image: line.packageSnapshot?.image,
        vendorType: line.packageSnapshot?.vendorType,
        variantType: line.packageSnapshot?.variantType,
        gstRatePercent: quoteLine.gstRatePercent ?? null,
        gstInclusive: !!quoteLine.gstInclusive,
        policyProfile: line.packageSnapshot?.policyProfile ?? null,
        // Full vendor-editable feature set, frozen on the CheckoutSession
        // line at buildLine/variant-switch time (customerCheckoutController.js)
        // — carried through unchanged so a vendor editing their live Package
        // after this booking exists (new items, renamed setups, etc.) can
        // never alter what this specific booking says was actually booked.
        // PackageSnapshotSchema.deliverables already existed (shared with
        // the vendor-side manual-booking/enquiry paths, see
        // utils/packageDeliverables.js) — this customer path just never
        // populated it until now.
        deliverables: line.packageSnapshot?.deliverables ?? null,
      },
      paymentType: assumeFullyPaid ? "FullPaid" : isFree ? "FreeBooking" : "AdvancePaid",
      status: "NewBooking", // awaiting vendor acknowledgement — the new schema's own default/first status, never auto-Confirmed here
      paymentMilestones: milestones,
      pricing: {
        basePrice: quoteLine.packagePriceTotal || 0,
        itemsAdded: round2((line.selectedItems || []).filter((s) => s.isChargeable).reduce((sum, s) => sum + (s.price || 0), 0)) || 0,
        addonsAdded: round2((line.selectedAddOns || []).reduce((sum, a) => sum + a.price * a.quantity, 0)) || 0,
        taxRatePct: quoteLine.gstRatePercent ?? 0,
        taxLabel: "GST",
        updatedAt: new Date(),
      },
      totalReceived: totalReceivedForLine,
      // PDP "Customize items" workshop requests, carried through from the
      // checkout line (which carried them from the cart item) — see
      // Booking.js's CustomizeRequestSchema comment for the full chain.
      customizeRequests: line.customizeRequests || [],
      // Same chain, for the vendor-palette colour picks (item-details view) —
      // see Booking.js's ColourPreferenceSchema comment. Never a request,
      // but real customer data the vendor should still see on the booking.
      colourPreferences: line.colourPreferences || [],
      // Same chain (Cart -> CheckoutSession line -> here) for the selected
      // add-ons themselves — previously dropped entirely at this step (see
      // Booking.js's SelectedAddOnSchema comment, added 2026-09-17). Not
      // just their total (which goes into pricing.addonsAdded above): the
      // customer's booking detail screen lists each one, and the package
      // they came from may be edited later.
      selectedAddOns: line.selectedAddOns || [],
      // Same chain, for the choose-N item picks — previously dropped
      // entirely too (see Booking.js's SelectedItemSchema comment). Not
      // just their total (which goes into pricing.itemsAdded above): which
      // specific items were chosen, from which group, is otherwise
      // unrecoverable once the cart item/checkout session it came from is
      // gone.
      selectedItems: line.selectedItems || [],
      notes: line.specialRequest || null,
      // The cart-wide "Booking Notes" (Checkout Contact page's
      // BookingNotesSection.tsx) — ONE note the customer wrote for the whole
      // order, meant to reach every vendor on it (session.bookingNote was
      // already being captured on CheckoutSession, just never carried onto
      // the Booking itself — see Booking.js's own eventNote comment: the
      // vendor's booking details screen already has a box for exactly this,
      // it was just always empty). Not the same as `notes` above, which is
      // this ONE vendor's specific line.specialRequest.
      eventNote: session.bookingNote || null,
      // "Notes for vendor" image attachments — see CartItem.js's own
      // comment on noteAttachments for the full context/chain.
      noteAttachments: line.noteAttachments || [],
      // Customer convenience fee for THIS line, frozen from the locked
      // quote — this is a real amount the customer was charged, so it's
      // persisted (not re-derived on read) the same way totalAmount/
      // paymentMilestones are. See cartPricingService.js. `null` when
      // the quote couldn't compute one (no event date at checkout, etc.).
      convenienceFee: quoteLine.convenienceFee ?? null,
      convenienceFeeBreakdown: quoteLine.convenienceFeeBreakdown ?? null,
      // Commercial Engine economics locked with the quote (PRD §16) —
      // commission, MRER, fee components, rule versions. Immutable from here.
      commercialSnapshot: session.commercialSnapshots?.[String(line._id)] ?? null,
      // The actual event timing from the Contact page — ONE value for the
      // whole checkout session, carried onto every booking it produces (see
      // Booking.js's own eventTiming comment for why this is separate from
      // startTime/endTime above).
      eventTiming: {
        startTime: session.eventTiming?.startTime || null,
        endTime: session.eventTiming?.endTime || null,
      },
      // Same "one value for the whole session, carried onto every booking it
      // produces" pattern as eventTiming above — see CheckoutSession.js's
      // own comment on alternateCoordinator/gstin.
      alternateCoordinator: {
        name: session.alternateCoordinator?.name || null,
        phone: session.alternateCoordinator?.phone || null,
      },
      gstin: {
        businessName: session.gstin?.businessName || null,
        number: session.gstin?.number || null,
      },
    });
    // Vendor's own utility (utils/pricingBreakdown.js) — runs first so the
    // "Pricing Breakdown" card's own fields (subtotal/tax/etc.) are
    // populated the same way vendor-side reads them. That utility now has
    // its own gstInclusive branch (reads packageSnapshot.gstInclusive, set
    // just above), so it no longer double-counts tax already folded into
    // an inclusive package's price. totalAmount is still overwritten with
    // the REAL Cashfree-charged amount afterward regardless — belt and
    // suspenders, and this also protects the "milestones must sum to what's
    // actually charged" invariant already fixed once before (see Step 19's
    // info.txt writeup on why milestones and the token amount must agree in
    // rupees).
    applyPricingBreakdown(booking);
    booking.totalAmount = quoteLine.lineTotalInclGst || 0;
    initializeBookingPolicyState(booking, activeRules, { accepted: false });
    await booking.save();

    // Records what the vendor is owed for the checkout-time token payment —
    // does not move any real money; the business admin portal approves/
    // fires the actual payout against this same Transaction data (PM
    // decision 2026-10-10, see vendorPayoutService.js's own comment).
    // Skipped for assumeFullyPaid (off-platform payment confirmation): that
    // money was never actually collected via Cashfree through this app, so
    // there is nothing real to record as owed from a platform-held payment.
    if (!assumeFullyPaid) {
      const receivedMilestone = booking.paymentMilestones.find((m) => m.status === "Received");
      if (receivedMilestone && receivedMilestone.amount > 0) {
        await recordVendorMilestoneDue({
          booking,
          milestoneTitle: receivedMilestone.title,
          grossAmount: receivedMilestone.amount,
        });
      }
    }

    notifyNewBooking(booking);
    notifyIfDoubleBooked(booking);
    customerWhatsApp.bookingRequested(booking);
    if (booking.customizeRequests?.length) customerWhatsApp.customisationReceived(booking, booking.customizeRequests);

    createdBookingIds.push(booking._id);
    purchaseValue += round2((booking.totalAmount || 0) + (booking.convenienceFee || 0));
    if (line.packageId) purchasePackageIds.push(String(line.packageId));
    if (line.sourceCartItemId) bookedCartItemIds.push(String(line.sourceCartItemId));

    // NO slot reservation here (removed 2026-09-25). This used to call
    // reserveSlot() the instant payment landed, which marked the package's
    // availabilityCalendar "Booked" BEFORE the vendor had accepted
    // anything — and the only release path (bookingController.js's cancel)
    // is gated on `previousStatus === "Confirmed"`, so a booking cancelled
    // while still NewBooking/Viewed/InDiscussion never freed its date. The
    // entry then sat there permanently: the vendor's calendar showed the
    // day blocked and every later customer was refused that date.
    //
    // The pre-acceptance window is already covered WITHOUT a calendar
    // entry: computeAvailability counts live non-cancelled Bookings for
    // the vendor/date against dailyCapacity (packageAvailability.js), and
    // that signal self-heals on cancellation because the row simply stops
    // matching. Hard-reserving the calendar is now what ACCEPTING a
    // booking does (bookingController.js's syncPackageBooked), which is
    // the one point where the vendor has actually committed to the date.
  }

  payment.bookingCreated = true;
  // Added 2026-08-27 (real Cashfree redirect integration) — see Payment.js's
  // own comment on createdBookingIds for why every path that creates
  // bookings sets this, not just the real-Cashfree one.
  payment.createdBookingIds = createdBookingIds;
  await payment.save();

  // A booked item no longer belongs in the cart. Only the lines that actually
  // became bookings are removed (a skipped/unavailable line stays), and a failure
  // here must never undo or fail a booking that already exists.
  if (bookedCartItemIds.length > 0) {
    try {
      await CartItem.deleteMany({ _id: { $in: bookedCartItemIds } });
    } catch (err) {
      console.error("[bookingCreationService] Could not clear booked items from the cart:", err.message);
    }
  }

  // Server-side Meta Conversions API Purchase (de-duplicated against the browser
  // Pixel by event_id). This is the ONLY place it is sent: every way bookings get
  // created (Cashfree webhook, the status-poll recheck, free checkout and offline
  // confirmation) funnels through this function, and each caller only reaches it
  // when Payment.bookingCreated is still false, so one Payment can never send it
  // twice. Fire-and-forget — it never throws and never delays or fails booking creation.
  if (createdBookingIds.length > 0) {
    void sendMetaPurchaseEvent({
      bookingIds: createdBookingIds,
      value: round2(purchaseValue),
      customer: {
        id: session.customerId,
        email: session.contactDetails?.email,
        phone: session.contactDetails?.phone,
      },
      tracking: session.tracking || {},
      eventSourceUrl: process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL.replace(/\/$/, "")}/booking-success` : undefined,
      contentIds: purchasePackageIds,
    });
  }

  return createdBookingIds;
}

export default createBookingsFromCheckoutSession;

/**
 * Tells the vendor about a booking that just came in. Requests to change the
 * package lead the row; otherwise it says whether a token was paid.
 */
function notifyNewBooking(booking) {
  const requestCount = booking.customizeRequests?.length || 0;
  const token = booking.paymentMilestones?.find((m) => m.status === "Received");
  const type =
    requestCount > 0
      ? "booking.newWithRequests"
      : booking.paymentType === "AdvancePaid" && token?.amount > 0
        ? "booking.newTokenPaid"
        : "booking.newRequest";
  notifyVendor(type, {
    ...contextFromDeal(booking),
    requestCount,
    amount: token?.amount,
    // The webhook and the status poll can both finish one checkout.
    dedupeKey: `booking.new:${booking.bookingId}`,
  });
}

// "HH:MM" -> minutes past midnight, or null.
const minutesOf = (t) => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? "").trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

// Two bookings clash unless both have a slot and the slots don't overlap.
// A slot ending at or before its start runs past midnight.
const slotsOverlap = (a, b) => {
  const span = (x) => {
    const start = minutesOf(x.startTime);
    const end = minutesOf(x.endTime);
    if (start == null || end == null) return null;
    return [start, end <= start ? end + 24 * 60 : end];
  };
  const [sa, sb] = [span(a), span(b)];
  if (!sa || !sb) return true;
  return sa[0] < sb[1] && sb[0] < sa[1];
};

/**
 * Warns the vendor when a new booking lands on a day and slot already taken
 * by as many live bookings as the package can run at once
 * (bookingCapacity.simultaneousBookings, 1 when unset — the same limit
 * packageAvailability.js applies). Bookings don't hold the date until the
 * vendor accepts (see Booking.js slotOccupyingFilter), so requests beyond
 * that limit can still arrive; this is the vendor's cue to pick. Never
 * throws.
 */
async function notifyIfDoubleBooked(booking) {
  try {
    const day = istDayRange(booking.eventDate);
    if (!day) return;
    const sameDay = await Booking.find({
      vendorId: booking.vendorId,
      _id: { $ne: booking._id },
      eventDate: { $gte: day.start, $lt: day.end },
      status: { $in: [...PRE_ACCEPTANCE_STATUSES, "Confirmed"] },
    })
      .select("startTime endTime")
      .lean();
    const overlapping = sameDay.filter((other) => slotsOverlap(booking, other)).length;
    if (!overlapping) return;
    const pkg = booking.packageId
      ? await Package.findById(booking.packageId).select("bookingCapacity").lean()
      : null;
    if (overlapping < (pkg?.bookingCapacity?.simultaneousBookings ?? 1)) return;
    notifyVendor("booking.doubleBookingRisk", {
      ...contextFromDeal(booking),
      dateKey: day.key,
      dedupeKey: `booking.doubleBooking:${booking.bookingId}`,
    });
  } catch (error) {
    console.error(`[notify] double-booking check for ${booking?.bookingId} failed:`, error.message);
  }
}
