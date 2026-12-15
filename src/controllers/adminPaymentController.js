import mongoose from "mongoose";
import Payment from "../models/Payment.js";
import Booking from "../models/Booking.js";
import { actingAdminName } from "../middlewares/adminAuth.js";

/**
 * Customer payments the system took but could not credit to an instalment,
 * so a person has to settle them:
 *
 *   already_paid — the instalment was already paid by another order (two
 *                  payments overlapped, e.g. the booking page's combined Pay
 *                  and an older single-instalment link): the customer paid
 *                  twice and is owed this amount back.
 *   missing      — the booking or instalment no longer exists.
 *   error        — crediting failed after the payment was claimed.
 *
 * A Combined payment (one order across an event's bookings) is listed per
 * item; a single-instalment payment as one row. The refund itself is made in
 * Cashfree; settling here records what was done. No money moves.
 */

const OPEN_OUTCOMES = ["already_paid", "missing", "error"];

const isObjectId = (v) => mongoose.isValidObjectId(v) && /^[0-9a-fA-F]{24}$/.test(String(v));

/** One row per amount that needs settling. */
function rowsOf(payment) {
  const base = {
    paymentId: String(payment._id),
    cfOrderId: payment.cfOrderId,
    paymentType: payment.paymentType,
    customerId: payment.customerId,
    paidAt: payment.paidAt,
    orderAmount: payment.amount,
  };
  if (payment.paymentType === "Combined") {
    return (payment.items || [])
      .filter((i) => OPEN_OUTCOMES.includes(i.outcome))
      .map((i) => ({
        ...base,
        bookingObjectId: i.bookingId,
        milestoneId: i.milestoneId,
        title: i.title,
        amount: i.amount,
        outcome: i.outcome,
        settlement: i.settlement || null,
      }));
  }
  if (!payment.applyOutcome) return [];
  return [
    {
      ...base,
      bookingObjectId: payment.bookingId,
      milestoneId: payment.milestoneId,
      title: payment.milestoneLabel,
      amount: payment.amount,
      outcome: payment.applyOutcome,
      settlement: payment.settlement || null,
    },
  ];
}

/**
 * @route GET /api/admin/payments/needs-settlement
 * @query status open (default) | settled | all
 */
export const listNeedsSettlement = async (req, res) => {
  try {
    const status = req.query.status || "open";
    const payments = await Payment.find({
      status: "PAID",
      $or: [
        { paymentType: "Combined", "items.outcome": { $in: OPEN_OUTCOMES } },
        { applyOutcome: { $in: ["already_paid", "missing"] } },
      ],
    })
      .sort({ paidAt: -1 })
      .limit(500)
      .lean();

    let rows = payments.flatMap(rowsOf);
    if (status === "open") rows = rows.filter((r) => !r.settlement);
    else if (status === "settled") rows = rows.filter((r) => r.settlement);

    // The public booking ref ("EVT…") and what the instalment is now.
    const ids = [...new Set(rows.map((r) => r.bookingObjectId).filter(isObjectId))];
    const bookings = ids.length
      ? await Booking.find({ _id: { $in: ids } }).select("bookingId customerId vendorId eventDate status paymentMilestones").lean()
      : [];
    const byId = new Map(bookings.map((b) => [String(b._id), b]));
    const data = rows.map((r) => {
      const b = byId.get(String(r.bookingObjectId));
      const m = b?.paymentMilestones?.find((x) => String(x._id) === String(r.milestoneId));
      return {
        ...r,
        bookingId: b?.bookingId ?? null,
        bookingStatus: b?.status ?? null,
        eventDate: b?.eventDate ?? null,
        vendorId: b?.vendorId ?? null,
        milestone: m ? { title: m.title, amount: m.amount, status: m.status, receivedDate: m.receivedDate ?? null } : null,
      };
    });

    return res.json({
      success: true,
      data,
      total: data.length,
      owed: Math.round(data.filter((r) => !r.settlement).reduce((s, r) => s + r.amount, 0) * 100) / 100,
    });
  } catch (error) {
    console.error("listNeedsSettlement error:", error);
    return res.status(500).json({ success: false, message: "Could not load payments needing settlement" });
  }
};

/**
 * @route POST /api/admin/payments/:paymentId/settle
 * @body { milestoneId? (required for a Combined payment), bookingId? (Booking _id, to
 *        tell two items apart), action, reference?, note, adminName? }
 * Written once: settling the same amount again is 409 ALREADY_SETTLED.
 */
export const settlePayment = async (req, res) => {
  try {
    const { paymentId } = req.params;
    if (!isObjectId(paymentId)) return res.status(404).json({ success: false, message: "Payment not found" });
    const { milestoneId, bookingId, action, reference, note, adminName } = req.body;
    const settlement = { action, reference: reference || null, note, by: actingAdminName(req, adminName), at: new Date() };

    const payment = await Payment.findById(paymentId).lean();
    if (!payment || payment.status !== "PAID") return res.status(404).json({ success: false, message: "Payment not found" });

    if (payment.paymentType === "Combined") {
      if (!milestoneId) return res.status(400).json({ success: false, message: "milestoneId is required for a combined payment" });
      const matches = payment.items.filter(
        (i) => i.milestoneId === milestoneId && (!bookingId || String(i.bookingId) === String(bookingId))
      );
      if (matches.length !== 1) {
        return res.status(matches.length ? 400 : 404).json({
          success: false,
          message: matches.length ? "Several items match — send bookingId too" : "That item is not part of this payment",
        });
      }
      const item = matches[0];
      if (!OPEN_OUTCOMES.includes(item.outcome)) {
        return res.status(409).json({ success: false, code: "NOTHING_TO_SETTLE", message: "That item was credited normally" });
      }
      const result = await Payment.updateOne(
        {
          _id: payment._id,
          items: { $elemMatch: { bookingId: item.bookingId, milestoneId: item.milestoneId, outcome: { $in: OPEN_OUTCOMES }, settlement: null } },
        },
        { $set: { "items.$.settlement": settlement } }
      );
      if (!result.modifiedCount) return res.status(409).json({ success: false, code: "ALREADY_SETTLED", message: "Already settled" });
    } else {
      if (!payment.applyOutcome) {
        return res.status(409).json({ success: false, code: "NOTHING_TO_SETTLE", message: "This payment was credited normally" });
      }
      const result = await Payment.updateOne({ _id: payment._id, applyOutcome: { $ne: null }, settlement: null }, { $set: { settlement } });
      if (!result.modifiedCount) return res.status(409).json({ success: false, code: "ALREADY_SETTLED", message: "Already settled" });
    }

    console.log(`[admin-payments] Payment ${paymentId}${milestoneId ? ` item ${milestoneId}` : ""} settled as ${action} by ${settlement.by || "(unnamed)"}`);
    const fresh = await Payment.findById(paymentId).lean();
    return res.json({ success: true, data: rowsOf(fresh) });
  } catch (error) {
    console.error("settlePayment error:", error);
    return res.status(500).json({ success: false, message: "Could not settle this payment" });
  }
};
