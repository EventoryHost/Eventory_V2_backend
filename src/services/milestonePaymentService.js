import mongoose from "mongoose";
import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import { round2 } from "../utils/money.js";
import { recordVendorMilestoneDue } from "./vendorPayoutService.js";
import { contextFromDeal, notifyVendor, resolveVendorActions } from "./vendorNotificationService.js";

/**
 * Applies a confirmed-PAID Step 22 milestone payment to its Booking — Phase
 * 5 Step 22 ("Pay-milestone endpoint: Pay Advance 2 / Pay Remaining"). This
 * is the milestone-payment counterpart to bookingCreationService.js's
 * createBookingsFromCheckoutSession: same idempotent-by-caller contract
 * (only ever invoked once per Payment, guarded by the caller checking
 * payment.status/bookingCreated BEFORE calling this — see
 * customerPaymentController.js), but here there's no new Booking to
 * create — it pays down one that already exists.
 *
 * Deliberately generic over which milestone it is (identified by title now,
 * a free-text field — see bookingCreationService.js's 2026-08-27 rewrite
 * note) rather than separate "pay advance 2" / "pay remaining" functions —
 * the caller already resolved WHICH milestone via
 * payment.milestoneId, so this just marks that one Received and updates
 * the Booking's running totals. Matches this step's own title, which names
 * two example milestones, not two separate endpoints.
 */
export async function applyMilestonePaymentToBooking(payment) {
  const { booking, credited } = await creditAndSave(
    payment.bookingId,
    payment.milestoneId,
    payment.amount,
    payment.paidAt || new Date(),
    payment._id
  );
  if (!booking || !credited) {
    if (!booking) console.error(`[milestonePaymentService] Booking ${payment.bookingId} not found for paid Payment ${payment._id} — cannot apply.`);
    await markUncredited(payment, "missing");
    return null;
  }
  // Guard against a webhook retry landing here a second time for the same
  // milestone (belt-and-suspenders alongside the caller's own
  // payment.status terminal-state check) — never double-credit. This
  // payment was never applied (bookingCreated is only set below), so the
  // milestone was paid by another payment: the customer paid twice.
  if (credited.alreadyPaid) {
    await markUncredited(payment, "already_paid");
    return booking;
  }

  payment.bookingCreated = true; // reused as "applied to its booking" for this payment type — see Payment.js comment
  await payment.save();

  await afterCredit(booking, credited.milestone, payment.amount, credited.shortBy, payment._id);
  return booking;
}

/**
 * Flags a paid single-milestone payment that could not be credited, for the
 * team's settlement list (GET /api/admin/payments/needs-settlement). Only
 * while it is still unapplied and unflagged, so a webhook retry or status
 * poll repeating this changes nothing.
 */
async function markUncredited(payment, outcome) {
  console.error(`[milestonePaymentService] Payment ${payment._id} (₹${payment.amount}) for ${payment.bookingId}/${payment.milestoneId} — ${outcome}. Needs manual settlement.`);
  await Payment.updateOne(
    { _id: payment._id, bookingCreated: { $ne: true }, applyOutcome: null },
    { $set: { applyOutcome: outcome } }
  );
}

/**
 * Loads the booking, credits the milestone and saves — reloading and trying
 * again when the save loses a race with another edit of the payment plan
 * (an extra charge approved at that moment adds a milestone, which moves
 * the document's version). Each attempt starts from the fresh document, so
 * a milestone paid in between is seen as already paid, never credited
 * twice. Returns { booking, credited } as creditMilestone does.
 */
async function creditAndSave(bookingId, milestoneId, amount, paidAt, paymentId) {
  for (let attempt = 1; ; attempt++) {
    const booking = await Booking.findById(bookingId);
    if (!booking) return { booking: null, credited: null };
    const credited = creditMilestone(booking, milestoneId, amount, paidAt, paymentId);
    if (!credited || credited.alreadyPaid) return { booking, credited };
    try {
      await booking.save();
      return { booking, credited };
    } catch (error) {
      if (error instanceof mongoose.Error.VersionError && attempt < 4) {
        console.warn(`[milestonePaymentService] Booking ${bookingId} changed while crediting Payment ${paymentId} — retrying (${attempt}).`);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Marks one milestone of `booking` paid with `amount` (not saved — the
 * caller saves). Returns { milestone, shortBy }, { alreadyPaid: true } when
 * the milestone was already Received, or null when it no longer exists.
 *
 * If the vendor raised the milestone after the order was made, the order
 * paid the old, smaller amount: what was paid is credited as its own
 * Received part and the difference stays due on the milestone, rather than
 * marking the whole (larger) instalment paid.
 */
function creditMilestone(booking, milestoneId, amount, paidAt, paymentId) {
  const milestone = booking.paymentMilestones.id(milestoneId);
  if (!milestone) {
    console.error(`[milestonePaymentService] Milestone ${milestoneId} not found on Booking ${booking._id} for paid Payment ${paymentId} — cannot apply.`);
    return null;
  }
  if (milestone.status === "Received") return { alreadyPaid: true, milestone };

  const shortBy = round2((milestone.amount || 0) - (amount || 0));
  if (shortBy > 0.01) {
    milestone.amount = shortBy;
    milestone.percentage = null;
    booking.paymentMilestones.push({
      title: `${milestone.title} (part paid)`,
      percentage: null,
      amount: round2(amount),
      dueDate: milestone.dueDate || null,
      status: "Received",
      receivedDate: paidAt,
    });
    console.warn(`[milestonePaymentService] Payment ${paymentId} covered ${amount} of milestone ${milestone._id} on Booking ${booking._id}; ${shortBy} is still due.`);
  } else {
    milestone.status = "Received";
    milestone.receivedDate = paidAt;
    // An extra charge's milestone: the charge's own trail says it's paid.
    const charge = milestone.extraChargeId ? booking.extraCharges?.id(milestone.extraChargeId) : null;
    if (charge) {
      charge.history.push({ at: paidAt, action: "paid", by: { kind: "Customer", id: booking.customerId ?? null }, note: `Payment ${paymentId}` });
    }
  }

  booking.totalReceived = round2((booking.totalReceived || 0) + amount);
  // Once the running total covers the full booking amount, reflect that on
  // paymentType — the existing enum already distinguishes "AdvancePaid"
  // from "FullPaid" (set at Step 19 for the checkout-time token payment);
  // a fully-paid-off booking via later milestones is the same state, just
  // reached later.
  if (booking.totalReceived >= booking.totalAmount && booking.paymentType !== "FreeBooking") {
    booking.paymentType = "FullPaid";
  }
  return { milestone, shortBy };
}

/** The vendor-facing side effects of one credited milestone. */
async function afterCredit(booking, milestone, amount, shortBy, paymentId, dedupeId = paymentId) {
  // Records what the vendor is now owed for this milestone — does not move
  // any real money. The business admin portal approves/fires the actual
  // payout against this same Transaction data — PM decision 2026-10-10.
  await recordVendorMilestoneDue({
    booking,
    milestoneTitle: milestone.title,
    grossAmount: amount,
    extraChargeId: milestone.extraChargeId ?? null,
  });
  // dedupeId is the payment for a single-milestone payment; a Combined one
  // credits several vendors under one payment, so each item needs its own.
  notifyMilestonePaid(booking, milestone, { _id: dedupeId, amount }, shortBy);
}

/**
 * Applies a confirmed-PAID "Combined" payment (one Cashfree order for
 * several milestones across one event's bookings — see Payment.items) to
 * every booking it covers. Same idempotent-by-caller contract as
 * applyMilestonePaymentToBooking, plus a per-item claim: each item is
 * atomically marked applied on the Payment BEFORE its booking is credited,
 * so the webhook and the status poll running at once can't both credit the
 * same milestone. (The cost of that ordering: if crediting then throws, the
 * item stays claimed but uncredited — it is logged with outcome "error" for
 * the team to settle by hand, which is far safer than a double credit.)
 *
 * Each item ends with an `outcome`:
 *   credited      — the milestone is paid (or part paid, see creditMilestone)
 *   already_paid  — it was paid some other way before this order landed:
 *                   the customer paid twice for it and is owed that amount
 *   missing       — the booking or milestone no longer exists
 *   error         — crediting threw after the claim
 * Anything but "credited" is logged loudly; the money needs a human.
 */
export async function applyCombinedPaymentToBookings(payment) {
  const paidAt = payment.paidAt || new Date();
  for (const item of payment.items) {
    // Claim this one item. matchedCount 0 = someone else already did.
    const claim = await Payment.updateOne(
      {
        _id: payment._id,
        items: { $elemMatch: { bookingId: item.bookingId, milestoneId: item.milestoneId, appliedAt: null } },
      },
      { $set: { "items.$.appliedAt": new Date() } }
    );
    if (!claim.modifiedCount) continue;

    let outcome = "credited";
    try {
      const { booking, credited } = await creditAndSave(item.bookingId, item.milestoneId, item.amount, paidAt, payment._id);
      if (!credited) {
        outcome = "missing";
      } else if (credited.alreadyPaid) {
        outcome = "already_paid";
      } else {
        await afterCredit(
          booking,
          credited.milestone,
          item.amount,
          credited.shortBy,
          payment._id,
          `${payment._id}:${item.bookingId}:${item.milestoneId}`
        );
      }
    } catch (error) {
      outcome = "error";
      console.error(`[milestonePaymentService] Crediting ${item.bookingId}/${item.milestoneId} from Combined Payment ${payment._id} failed:`, error);
    }
    if (outcome !== "credited") {
      console.error(`[milestonePaymentService] Combined Payment ${payment._id}: item ${item.bookingId}/${item.milestoneId} (₹${item.amount}) — ${outcome}. Needs manual settlement.`);
    }
    await Payment.updateOne(
      { _id: payment._id, items: { $elemMatch: { bookingId: item.bookingId, milestoneId: item.milestoneId } } },
      { $set: { "items.$.outcome": outcome } }
    );
  }

  const fresh = await Payment.findById(payment._id);
  if (fresh && fresh.items.every((i) => i.appliedAt) && !fresh.bookingCreated) {
    fresh.bookingCreated = true; // "applied to its bookings", as for a Milestone payment
    await fresh.save();
  }
  return fresh;
}

export default applyMilestonePaymentToBooking;

/** Tells the vendor a payment landed: part of an instalment, the last of
 * the booking, or one instalment with some still to come. */
function notifyMilestonePaid(booking, milestone, payment, shortBy) {
  const ctx = {
    ...contextFromDeal(booking),
    amount: payment.amount,
    milestoneTitle: milestone.title,
    // The webhook and the status poll can both apply one payment.
    dedupeKey: `payments.received:${payment._id}`,
  };
  const remaining = round2((booking.totalAmount || 0) - (booking.totalReceived || 0));
  // Nothing past due any more: the overdue reminder has done its job.
  const now = new Date();
  const stillOverdue = (booking.paymentMilestones || []).some(
    (m) => m.status !== "Received" && m.dueDate && m.dueDate < now
  );
  if (!stillOverdue) resolveVendorActions(booking.vendorId, booking.bookingId, ["payments.overdue"]);
  if (shortBy > 0.01) {
    notifyVendor("payments.partialReceived", { ...ctx, shortBy, due: round2(shortBy + payment.amount) });
  } else if (remaining <= 0.01) {
    notifyVendor("payments.fullyPaid", ctx);
  } else {
    notifyVendor("payments.milestoneReceived", { ...ctx, remaining });
  }
}
