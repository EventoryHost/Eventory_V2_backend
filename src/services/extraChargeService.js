import mongoose from "mongoose";
import {
  EXTRA_CHARGE_OPEN_STATUSES,
  EXTRA_CHARGE_WINDOW_HOURS,
  MAX_EXTRA_CHARGES,
  eventEndOf,
  istDayRange,
} from "../models/Booking.js";
import { buildPricingBreakdown } from "../utils/pricingBreakdown.js";

/**
 * Event-day extra charges (Booking.extraCharges) — every state change, in one
 * place, shared by the vendor, customer and admin routes so the money rules
 * can't drift between them.
 *
 * The money rule: a charge is never part of what the customer owes until it
 * is Approved. Approving it
 *   - adds its pre-GST amount to pricing.additionalCharges (the breakdown's
 *     "Additional Charges" row, which the vendor app already shows),
 *   - raises totalAmount by its total (amount + GST, priced by the same
 *     breakdown the customer sees), and
 *   - adds one Pending milestone of exactly that total (extraChargeId),
 * so the plan keeps adding up to the total and the customer pays exactly
 * the figure they approved. Removing an approved, unpaid charge reverses all
 * three. Pending / OnHold / Removed / Withdrawn charges never touch the
 * money.
 *
 * The functions here change the (Mongoose) booking in memory and return
 * { error } or a result; the caller saves with saveCharge() so a charge that
 * changed under it in the meantime is refused, never overwritten.
 */

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const fail = (status, message, extra = {}) => ({ error: { status, message, ...extra } });

const toPlain = (booking) => (typeof booking.toObject === "function" ? booking.toObject() : booking);

/** How a charge's milestone is titled in the plan (the vendor app lists it). */
export const milestoneTitleFor = (charge) => `Extra: ${charge.title}`.slice(0, 120);

/**
 * What `amount` (pre-GST) adds to this booking's total, tax included, priced
 * exactly as the breakdown prices the booking: GST on the subtotal at
 * pricing.taxRatePct, nothing extra when the package's GST is inclusive.
 */
export const quoteCharge = (booking, amount) => {
  const plain = toPlain(booking);
  const pricing = plain.pricing || {};
  const base = r2(pricing.additionalCharges || 0);
  const before = buildPricingBreakdown({ ...plain, pricing: { ...pricing, additionalCharges: base } });
  const after = buildPricingBreakdown({ ...plain, pricing: { ...pricing, additionalCharges: r2(base + amount) } });
  const total = r2(after.finalAmount - before.finalAmount);
  return {
    amount: r2(amount),
    taxRatePct: after.tax.ratePct || 0,
    taxIncluded: after.tax.amount === 0 && (after.tax.ratePct || 0) > 0,
    tax: r2(total - amount),
    total,
  };
};

/** When the vendor may raise charges: the event's IST day until 48 h after it ends. */
export const chargeWindow = (booking) => {
  const day = istDayRange(booking.eventDate);
  const end = eventEndOf(booking);
  if (!day || !end) return null;
  return { opensAt: day.start, closesAt: new Date(end.getTime() + EXTRA_CHARGE_WINDOW_HOURS * 3600 * 1000) };
};

const findCharge = (booking, chargeId) =>
  mongoose.isValidObjectId(chargeId) ? booking.extraCharges.id(chargeId) : null;

const record = (charge, action, by, { from = null, to = null, note = null, at = new Date() } = {}) => {
  charge.history.push({ at, action, by, from, to, note: note || null });
};

/**
 * Saves `booking` only if `charge` is still in the status it was loaded in
 * (and, for money-moving transitions, the booking's total and additional
 * charges haven't moved either). Returns { error } when it lost a race.
 */
export const saveCharge = async (booking, charge, loaded) => {
  booking.$where = {
    extraCharges: { $elemMatch: { _id: charge._id, status: loaded.status } },
    ...(loaded.money
      ? {
          totalAmount: storedEquals(loaded.money.totalAmount),
          "pricing.additionalCharges": storedEquals(loaded.money.additionalCharges),
        }
      : {}),
  };
  try {
    await booking.save();
    return {};
  } catch (error) {
    if (error instanceof mongoose.Error.VersionError || error instanceof mongoose.Error.DocumentNotFoundError) {
      return fail(409, "This charge or the booking changed a moment ago. Refresh and try again.", { code: "CHARGE_CHANGED" });
    }
    throw error;
  } finally {
    booking.$where = undefined;
  }
};

// A field the schema defaults to 0 may be missing from an older document
// (Mongoose fills the default in memory only), so 0 also matches missing.
const storedEquals = (value) => (value == null || value === 0 ? { $in: [0, null] } : value);

/** What saveCharge needs to remember before a transition. */
export const snapshot = (booking, charge, { money = false } = {}) => ({
  status: charge.status,
  money: money
    ? {
        totalAmount: booking.get("totalAmount") ?? null,
        additionalCharges: booking.get("pricing.additionalCharges") ?? null,
      }
    : null,
});

// ─── transitions ────────────────────────────────────────────

/**
 * Raise a charge (vendor, or Eventory on the vendor's behalf). `enforceWindow`
 * is the vendor's limit; Eventory may raise outside it.
 */
export const raiseCharge = (booking, input, by, { now = new Date(), enforceWindow = true } = {}) => {
  if (booking.status !== "Confirmed") {
    return fail(400, `Extra charges can only be raised on a confirmed booking (this one is ${booking.status}).`);
  }
  if (enforceWindow) {
    const window = chargeWindow(booking);
    if (!window) return fail(400, "This booking has no event date.");
    if (now < window.opensAt) return fail(409, "Extra charges can be raised from the event day.", { code: "CHARGE_WINDOW" });
    if (now > window.closesAt) {
      return fail(409, `Extra charges can be raised until ${EXTRA_CHARGE_WINDOW_HOURS} hours after the event ends.`, { code: "CHARGE_WINDOW" });
    }
  }
  if ((booking.extraCharges || []).length >= MAX_EXTRA_CHARGES) {
    return fail(409, `A booking can carry at most ${MAX_EXTRA_CHARGES} extra charges.`);
  }
  const quote = quoteCharge(booking, input.amount);
  if (!(quote.total > 0)) return fail(400, "amount must be more than zero");

  booking.extraCharges.push({
    title: input.title.trim(),
    reason: input.reason?.trim() || null,
    proofPhotos: input.proofPhotos || [],
    ...quote,
    status: "Pending",
    raisedBy: by,
    raisedAt: now,
    history: [{ at: now, action: "raised", by, to: "Pending", note: null }],
  });
  return { charge: booking.extraCharges[booking.extraCharges.length - 1] };
};

/**
 * Approve: the customer ("This looks right", from Pending, with the total
 * they were shown) or Eventory (from Pending or OnHold, with a note). The
 * total is re-priced first; if it moved, the charge carries the new figure
 * and a customer approval naming the old one is refused (AMOUNT_CHANGED) —
 * the caller still saves, so the page shows the new figure next time.
 */
export const approveCharge = (booking, chargeId, by, { expectedTotal = null, note = null, from = ["Pending"], now = new Date() } = {}) => {
  const charge = findCharge(booking, chargeId);
  if (!charge) return fail(404, "Extra charge not found");
  if (booking.status !== "Confirmed") {
    return fail(400, `Charges can only be approved on a confirmed booking (this one is ${booking.status}).`);
  }
  if (!from.includes(charge.status)) {
    return fail(409, `This charge is ${charge.status === "OnHold" ? "on hold" : charge.status.toLowerCase()}, so it can't be approved.`, {
      code: "CHARGE_NOT_OPEN",
      chargeStatus: charge.status,
    });
  }

  const quote = quoteCharge(booking, charge.amount);
  let repriced = false;
  if (quote.total !== r2(charge.total)) {
    record(charge, "repriced", { kind: "Admin", name: "System" }, {
      at: now,
      note: `Total ${r2(charge.total)} → ${quote.total} (the booking's GST changed)`,
    });
    Object.assign(charge, { taxRatePct: quote.taxRatePct, taxIncluded: quote.taxIncluded, tax: quote.tax, total: quote.total });
    repriced = true;
  }
  if (expectedTotal != null && Math.abs(r2(expectedTotal) - quote.total) >= 0.01) {
    return { charge, repriced, error: { status: 409, code: "AMOUNT_CHANGED", message: "This charge's amount changed. Check it and approve again.", total: quote.total } };
  }

  booking.pricing.additionalCharges = r2((booking.pricing.additionalCharges || 0) + charge.amount);
  booking.pricing.updatedAt = now;
  booking.totalAmount = r2((booking.totalAmount || 0) + quote.total);

  // Collected with the payment due on the event day — or, approved later,
  // as its own payment due now. Already asked for (the vendor's "request
  // payment"), it's due straight away like the rest of the balance.
  const eventDay = booking.eventDate ? new Date(booking.eventDate) : null;
  const requested = !!booking.paymentRequestedAt;
  booking.paymentMilestones.push({
    title: milestoneTitleFor(charge),
    percentage: null,
    amount: quote.total,
    dueDate: eventDay && eventDay > now ? eventDay : now,
    status: requested ? "PaymentDue" : "Pending",
    extraChargeId: charge._id,
  });
  charge.milestoneId = booking.paymentMilestones[booking.paymentMilestones.length - 1]._id;
  if (booking.paymentType === "FullPaid") booking.paymentType = "AdvancePaid";

  const previous = charge.status;
  Object.assign(charge, { status: "Approved", decidedBy: by, decidedAt: now, decisionNote: note || null });
  record(charge, "approved", by, { at: now, from: previous, to: "Approved", note });
  return { charge, repriced };
};

/** The customer asked about it ("Something's not right"): on hold with their ticket. */
export const holdCharge = (booking, chargeId, by, { ticket = null, now = new Date() } = {}) => {
  const charge = findCharge(booking, chargeId);
  if (!charge) return fail(404, "Extra charge not found");
  if (charge.status !== "Pending") {
    return fail(409, `This charge is ${charge.status === "OnHold" ? "already on hold" : charge.status.toLowerCase()}.`, {
      code: "CHARGE_NOT_OPEN",
      chargeStatus: charge.status,
    });
  }
  Object.assign(charge, { status: "OnHold", heldAt: now, holdTicket: ticket });
  record(charge, "held", by, { at: now, from: "Pending", to: "OnHold", note: ticket ? `Ticket ${ticket}` : null });
  return { charge };
};

/**
 * Eventory takes it off. A Pending/OnHold charge simply closes; an Approved
 * one is reversed out of the total and the plan — only while its milestone
 * is still wholly unpaid (a paid charge is a refund, settled by hand).
 */
export const removeCharge = (booking, chargeId, by, { note, now = new Date() } = {}) => {
  const charge = findCharge(booking, chargeId);
  if (!charge) return fail(404, "Extra charge not found");
  if (!["Pending", "OnHold", "Approved"].includes(charge.status)) {
    return fail(409, `This charge is already ${charge.status.toLowerCase()}.`, { code: "CHARGE_NOT_OPEN", chargeStatus: charge.status });
  }
  const previous = charge.status;
  if (previous === "Approved") {
    const milestone = charge.milestoneId ? booking.paymentMilestones.id(charge.milestoneId) : null;
    if (milestone?.status === "Received") {
      return fail(409, "This charge is already paid. Refund it instead of removing it.", { code: "CHARGE_PAID" });
    }
    if (milestone && Math.abs(r2(milestone.amount) - r2(charge.total)) >= 0.01) {
      return fail(409, "Part of this charge is already paid. Settle it by hand.", { code: "CHARGE_PART_PAID" });
    }
    booking.pricing.additionalCharges = r2(Math.max(0, (booking.pricing.additionalCharges || 0) - charge.amount));
    booking.pricing.updatedAt = now;
    booking.totalAmount = r2((booking.totalAmount || 0) - charge.total);
    if (milestone) booking.paymentMilestones.pull(milestone._id);
    charge.milestoneId = null;
    if (booking.paymentMilestones.length && booking.paymentMilestones.every((m) => m.status === "Received") && booking.paymentType !== "FreeBooking") {
      booking.paymentType = "FullPaid";
    }
  }
  Object.assign(charge, { status: "Removed", decidedBy: by, decidedAt: now, decisionNote: note || null });
  record(charge, "removed", by, { at: now, from: previous, to: "Removed", note });
  return { charge, reversed: previous === "Approved" };
};

/** The vendor takes it back before it's approved. */
export const withdrawCharge = (booking, chargeId, by, { note = null, now = new Date() } = {}) => {
  const charge = findCharge(booking, chargeId);
  if (!charge) return fail(404, "Extra charge not found");
  if (!EXTRA_CHARGE_OPEN_STATUSES.includes(charge.status)) {
    return fail(409, `This charge is ${charge.status.toLowerCase()}, so it can't be withdrawn.`, {
      code: "CHARGE_NOT_OPEN",
      chargeStatus: charge.status,
    });
  }
  const previous = charge.status;
  Object.assign(charge, { status: "Withdrawn", decidedBy: by, decidedAt: now, decisionNote: note || null });
  record(charge, "withdrawn", by, { at: now, from: previous, to: "Withdrawn", note });
  return { charge };
};

// ─── reading ────────────────────────────────────────────────

/** Whether an approved charge's milestone is fully paid. */
export const chargePaid = (booking, charge) => {
  if (charge.status !== "Approved" || !charge.milestoneId) return false;
  const milestone = (booking.paymentMilestones || []).find((m) => String(m._id) === String(charge.milestoneId));
  return milestone?.status === "Received";
};

/** Σ pre-GST amounts of Approved charges — the floor for pricing.additionalCharges. */
export const approvedChargesAmount = (booking) =>
  r2((booking.extraCharges || []).filter((c) => c.status === "Approved").reduce((sum, c) => sum + (c.amount || 0), 0));

/**
 * A charge as the customer sees it: no audit trail, no admin notes, no
 * actor ids — only who raised/decided it (kind and, for a vendor, nothing
 * the page doesn't already show).
 */
export const customerChargeView = (booking, charge) => ({
  _id: String(charge._id),
  title: charge.title,
  reason: charge.reason ?? null,
  proofPhotos: charge.proofPhotos || [],
  amount: r2(charge.amount),
  taxRatePct: charge.taxRatePct || 0,
  taxIncluded: !!charge.taxIncluded,
  tax: r2(charge.tax),
  total: r2(charge.total),
  status: charge.status,
  raisedBy: charge.raisedBy?.kind ?? "Vendor",
  raisedAt: charge.raisedAt,
  decidedBy: charge.decidedBy?.kind ?? null,
  decidedAt: charge.decidedAt ?? null,
  heldAt: charge.heldAt ?? null,
  holdTicket: charge.holdTicket ?? null,
  milestoneId: charge.milestoneId ? String(charge.milestoneId) : null,
  paid: chargePaid(booking, charge),
});

/**
 * Whether paying `milestoneIds` on `booking` would settle its package
 * balance: every unpaid milestone that isn't a charge's is in the order.
 */
const settlesPackage = (booking, milestoneIds) => {
  const unpaid = (booking.paymentMilestones || []).filter((m) => m.status !== "Received" && !m.extraChargeId);
  return unpaid.length > 0 && unpaid.every((m) => milestoneIds.has(String(m._id)));
};

/**
 * The final-payment gate: an order that settles any booking's package
 * balance is refused while a charge anywhere in the event is still Pending
 * — the customer answers every charge before the last payment, so a charge
 * can't be slipped in after they've "paid in full". OnHold charges don't
 * block (they're not payable; Eventory settles them). Paying an approved
 * charge's own milestone, or an earlier instalment, is never blocked.
 *
 * `orderByBooking`: Map of booking _id string → Set of milestone id strings.
 * Returns null, or { status: 409, code: "CHARGES_PENDING", message, count }.
 */
export const pendingChargesGate = (groupBookings, orderByBooking) => {
  const active = groupBookings.filter((b) => !["Cancelled", "Declined"].includes(b.status));
  const pending = active.flatMap((b) => (b.extraCharges || []).filter((c) => c.status === "Pending"));
  if (!pending.length) return null;
  const settles = active.some((b) => {
    const ids = orderByBooking.get(String(b._id));
    return ids && settlesPackage(b, ids);
  });
  if (!settles) return null;
  const n = pending.length;
  return {
    status: 409,
    code: "CHARGES_PENDING",
    count: n,
    message: `Approve or ask about ${n === 1 ? "the extra charge" : `the ${n} extra charges`} on your event before the final payment.`,
  };
};
