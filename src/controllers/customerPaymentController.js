import crypto from "crypto";
import mongoose from "mongoose";
import cashfree from "../config/cashfree.js";
import Payment from "../models/Payment.js";
import CheckoutSession from "../models/CheckoutSession.js";
import Booking, { eventGroupFilter } from "../models/Booking.js";
import { computeContactValidation, computeLinesValidation } from "../services/checkoutValidationService.js";
import { createBookingsFromCheckoutSession } from "../services/bookingCreationService.js";
import {
  applyCombinedPaymentToBookings,
  applyMilestonePaymentToBooking,
} from "../services/milestonePaymentService.js";
import customerWhatsApp from "../services/customerWhatsAppEvents.js";
import { normalizePhone } from "../utils/phone.js";
import { round2 } from "../utils/money.js";
import { generatePaymentId } from "../utils/generateId.js";
import { bookingLookupQuery } from "./customerBookingController.js";
import { findQuoteDrift } from "../services/checkoutQuoteService.js";
import { pendingChargesGate } from "../services/extraChargeService.js";

/**
 * Cashfree Payment Gateway integration — Phase 4 Step 18. Researched from
 * V1's live controllers/cashfree.js (see info.txt for the full writeup) —
 * same gateway, same cashfree-pg SDK calls (PGCreateOrder/PGFetchOrder),
 * but NOT a copy of V1's business logic: V1's actual webhook handler
 * (handlePaymentSuccess/Failed/Dropped) turned out to be an unimplemented
 * stub ("// Add your payment success logic here") — V1's REAL payment
 * confirmation happens client-triggered, after the browser redirects back
 * from Cashfree. The final Customer Portal BRD explicitly requires
 * server/webhook authority instead ("the client never marks a payment
 * successful... only the server webhook promotes it to paid" — Section
 * 11), so the webhook handler below is written for real, not modeled on
 * V1's stub.
 *
 * "Booking creation on payment success" (Phase 4 Step 19, this same file
 * now) triggers via src/services/bookingCreationService.js from exactly
 * two places — the webhook handler and the GET status poll's live-recheck
 * fallback — both guarded by Payment.bookingCreated so a webhook retry (or
 * a poll landing right after the webhook already fired) can never create
 * the same booking twice.
 */

// Cashfree's own documented webhook-signature algorithm: base64(HMAC-SHA256
// of `timestamp + rawBody`, keyed with the Payment Gateway client secret).
// Requires the EXACT raw bytes Cashfree sent — see app.js's express.json()
// `verify` callback, which captures req.rawBody for this purpose. V1's
// webhook handler only checked that the signature HEADERS were present,
// never actually verified them cryptographically — that gap is not
// repeated here.
// Added 2026-08-27 — real Cashfree HOSTED CHECKOUT redirect integration.
// Cashfree's order_meta.return_url tells Cashfree where to send the
// customer's BROWSER back to once they finish paying on Cashfree's own
// hosted page (this is what actually makes the "redirect to Cashfree,
// then back" flow work — PGCreateOrder calls before this never set it, so
// there was nowhere for Cashfree to redirect back to). Same FRONTEND_URL-
// with-a-localhost-fallback convention already used in app.js (OAuth
// redirect/CORS allowlist) — not a new env var. paymentId is OUR OWN
// already-known Payment._id (created before this URL is built), not
// Cashfree's own {order_id} template — no need for that since we already
// know everything the return page needs to look the payment back up.
// See pay-integrate.txt for the full frontend contract this return page
// must implement.
function buildPaymentReturnUrl(paymentId) {
  const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
  return `${frontendUrl}/payment/return?paymentId=${paymentId}`;
}

// Real bug found 2026-09-25: the idempotency reuse below (both /token and
// /milestone) used to hand back a PENDING payment's cfPaymentSessionId
// unconditionally. Cashfree payment sessions EXPIRE well before the Payment
// row's own status changes — nothing here ever re-checked with Cashfree, so
// a customer who opened "Continue to Payment" once, didn't finish, and came
// back later (or double-clicked after the session went stale) got handed a
// dead session_id straight into cashfree.checkout(), which is exactly
// Cashfree's own "payment_session_id is not present or is invalid" —
// looking identically to a sandbox/production mismatch even when both sides
// of that were already correct. Fixed by asking Cashfree directly whether
// the order is still ACTIVE before reusing its session_id; anything else
// (EXPIRED/TERMINATED/PAID/not found) falls through to minting a fresh
// order instead of resurfacing a session that can never actually open.
async function reusableExistingPayment(existing) {
  if (existing.status === "PAID") return existing;
  try {
    const orderResponse = await cashfree.PGFetchOrder(existing.cfOrderId);
    // PAID at Cashfree but still PENDING here = the webhook hasn't landed yet.
    // Marking it FAILED would make the webhook skip it (it only processes
    // PENDING rows) and leave a paid customer with no booking — keep it.
    if (["ACTIVE", "PAID"].includes(orderResponse?.data?.order_status)) return existing;
  } catch (err) {
    console.warn(`[customerPaymentController] Live re-check failed for order ${existing.cfOrderId}, minting a fresh order instead:`, err.message);
  }
  existing.status = "FAILED";
  existing.failureReason = "Payment session expired before the customer completed checkout";
  await existing.save();
  return null;
}

/**
 * What a Cashfree-confirmed PAID payment does, shared by the webhook and the
 * status poll's live re-check (whichever lands first). Every branch is
 * guarded by Payment.bookingCreated so a webhook retry, or the poll landing
 * right after the webhook, can never apply the same payment twice.
 */
async function applyPaidPayment(payment) {
  if (payment.paymentType === "Combined") {
    // Several milestones across one event's bookings, each claimed and
    // credited once (see applyCombinedPaymentToBookings).
    if (!payment.bookingCreated) await applyCombinedPaymentToBookings(payment);
    return;
  }
  if (payment.bookingId) {
    // Step 22 milestone payment — pays down an EXISTING Booking, no
    // CheckoutSession involved. bookingCreated is reused as "applied to its
    // booking" here (see Payment.js/milestonePaymentService.js comments).
    if (!payment.bookingCreated) await applyMilestonePaymentToBooking(payment);
    return;
  }
  const session = await CheckoutSession.findById(payment.checkoutSessionId);
  if (session && session.status !== "Completed") {
    session.status = "Completed";
    await session.save();
  }
  // Phase 4 Step 19 — creates the bookings for this checkout, once.
  if (session && !payment.bookingCreated) {
    // This can now be a RETRY of an earlier attempt that threw part-way
    // (see reconcilePayment). Bookings already written for this session must
    // not be written again — adopt them instead.
    const existing = await Booking.find({ checkoutSessionId: String(session._id) }).select("_id").lean();
    if (existing.length) {
      payment.bookingCreated = true;
      payment.createdBookingIds = existing.map((b) => String(b._id));
      await payment.save();
      return;
    }
    await createBookingsFromCheckoutSession(session, payment);
  }
}

/**
 * Brings one payment in line with Cashfree, whatever state it was left in.
 * Shared by the webhook, the status poll and the background sweep
 * (services/notificationScheduler.js), so a payment that is PAID at Cashfree
 * can no longer stay unpaid here:
 *
 *  - PENDING here: ask Cashfree. PAID -> mark paid and apply; EXPIRED etc ->
 *    FAILED; still open -> leave it.
 *  - PAID here but never applied (bookingCreated false, not flagged for
 *    settlement): apply it again. This is the case that used to be lost for
 *    good — the webhook marked the payment PAID and THEN applied it, so an
 *    error in applying (or a restart in between) left a paid payment whose
 *    booking never showed the money, and every later webhook retry or poll
 *    skipped it as "already processed".
 *
 * Safe to call repeatedly: applyPaidPayment is guarded by bookingCreated /
 * per-item claims and (for checkouts) by the bookings already written.
 * Returns the outcome, for logs and the repair script.
 */
export async function reconcilePayment(payment) {
  if (payment.status === "PAID") {
    if (payment.bookingCreated || payment.applyOutcome) return "already_applied";
    await applyPaidPayment(payment);
    return "applied_retry";
  }
  if (payment.status !== "PENDING") return "skipped";

  const orderResponse = await cashfree.PGFetchOrder(payment.cfOrderId);
  const orderStatus = orderResponse?.data?.order_status;

  if (orderStatus === "PAID") {
    payment.status = "PAID";
    payment.paidAt = payment.paidAt || new Date();
    await payment.save();
    await applyPaidPayment(payment);
    customerWhatsApp.paymentSucceeded(payment);
    return "paid_applied";
  }
  if (["EXPIRED", "TERMINATED", "TERMINATION_REQUESTED"].includes(orderStatus)) {
    payment.status = "FAILED";
    payment.failureReason = `Cashfree order status: ${orderStatus}`;
    await payment.save();
    customerWhatsApp.paymentFailed(payment);
    return "failed";
  }
  return "still_pending";
}

function isValidWebhookSignature(rawBody, timestamp, signature) {
  if (!rawBody || !timestamp || !signature) return false;
  const secret = process.env.CASHFREE_CLIENT_SECRET_PG;
  if (!secret) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(timestamp + rawBody)
    .digest("base64");
  // Timing-safe comparison — both buffers must be equal length for
  // timingSafeEqual, so a length mismatch (any tampering) is checked first.
  const expectedBuf = Buffer.from(expected);
  const givenBuf = Buffer.from(String(signature));
  return expectedBuf.length === givenBuf.length && crypto.timingSafeEqual(expectedBuf, givenBuf);
}

/**
 * @desc Create (or, on retry, return the existing) Cashfree order for a
 * checkout session's TOKEN amount. Re-runs Step 17's full "Validation
 * before Continue" check server-side — never trusts that the frontend
 * actually enforced canContinue before calling this.
 */
/**
 * Never charge a stale quote: if a line's variant was deactivated/deleted or
 * repriced since the quote was locked, re-lock it with the live prices and
 * refuse this attempt (409) so the customer sees — and pays — the real total.
 * Returns the response body to send, or null when the quote is still current.
 */
async function staleQuoteResponse(session) {
  const { drift, freshQuote } = await findQuoteDrift(session);
  if (!drift.length) return null;
  session.commercialSnapshots = freshQuote.commercialSnapshots ?? null;
  delete freshQuote.commercialSnapshots;
  session.lockedQuote = freshQuote;
  session.lockedAt = new Date();
  await session.save();
  return {
    status: "FAILED",
    code: "QUOTE_CHANGED",
    message: drift.some((d) => d.reason === "UNAVAILABLE")
      ? "A package in your checkout is no longer available — it has been taken out of your total. Please review and try again."
      : "A price in your checkout has changed — please review the updated total and try again.",
    drift,
    lockedQuote: freshQuote,
  };
}

export const createTokenPayment = async (req, res) => {
  try {
    const { checkoutSessionId } = req.body;

    const session = await CheckoutSession.findOne({ _id: checkoutSessionId, customerId: req.customer._id });
    if (!session) return res.status(404).json({ status: "FAILED", message: "Checkout session not found" });

    if (session.status === "Active" && session.expiresAt < new Date()) {
      session.status = "Expired";
      await session.save();
    }
    if (session.status !== "Active") {
      return res.status(410).json({ status: "FAILED", message: `This checkout session is ${session.status.toLowerCase()} — start a new one` });
    }

    const contact = computeContactValidation(session.contactDetails, req.customer);
    const lines = computeLinesValidation(session.lines);
    if (!contact.valid || !lines.valid) {
      return res.status(400).json({
        status: "FAILED",
        message: "Checkout session is not ready for payment",
        validation: { contact, lines },
      });
    }

    const tokenAmount = session.lockedQuote?.tokenAmountTotal;
    if (tokenAmount == null || tokenAmount <= 0) {
      return res.status(400).json({
        status: "FAILED",
        message:
          tokenAmount === 0
            ? "This session's token amount is zero — nothing to pay right now"
            : "Token amount is unavailable — one or more vendors haven't configured an advance/token, or the quote is stale (edit a line to re-lock it)",
      });
    }

    // Idempotency: a PENDING or PAID payment already exists for this exact
    // intent (session + Token) — return it rather than minting a second
    // Cashfree order, so a frontend retry/double-click/network-retry can
    // never create a duplicate charge attempt. A FAILED/EXPIRED/CANCELLED
    // prior attempt does NOT block a fresh one.
    const existingRaw = await Payment.findOne({
      checkoutSessionId: session._id,
      paymentType: "Token",
      status: { $in: ["PENDING", "PAID"] },
    }).sort({ createdAt: -1 });
    const existing = existingRaw ? await reusableExistingPayment(existingRaw) : null;
    if (existing) {
      return res.status(200).json({
        status: "SUCCESS",
        message: existing.status === "PAID" ? "This session's token payment is already complete" : "Reusing an existing pending payment",
        paymentId: existing._id,
        cfOrderId: existing.cfOrderId,
        paymentSessionId: existing.cfPaymentSessionId,
        amount: existing.amount,
        paymentStatus: existing.status,
      });
    }

    // Only now, about to mint a NEW order: never re-price the session while an
    // order for it may still be paid at Cashfree (the reuse above returned it).
    const stale = await staleQuoteResponse(session);
    if (stale) return res.status(409).json(stale);

    const cfOrderId = generatePaymentId();
    const idempotencyKey = `${session._id}:Token:${cfOrderId}`;

    const payment = await Payment.create({
      checkoutSessionId: session._id,
      customerId: req.customer._id,
      paymentType: "Token",
      amount: tokenAmount,
      cfOrderId,
      idempotencyKey,
      status: "PENDING",
    });

    const rawPhone = normalizePhone(session.contactDetails.phone); // "+91XXXXXXXXXX"
    const cashfreePhone = rawPhone ? rawPhone.slice(-10) : "0000000000"; // Cashfree examples use a bare 10-digit number

    try {
      const response = await cashfree.PGCreateOrder({
        order_id: cfOrderId,
        order_amount: tokenAmount,
        order_currency: "INR",
        customer_details: {
          customer_id: req.customer.id,
          customer_phone: cashfreePhone,
          customer_email: session.contactDetails.email || undefined,
          customer_name: session.contactDetails.name || undefined,
        },
        order_meta: {
          // Makes the actual hosted-checkout redirect flow work — see
          // buildPaymentReturnUrl's own comment above.
          return_url: buildPaymentReturnUrl(payment._id),
        },
        order_tags: {
          checkoutSessionId: String(session._id),
          paymentType: "Token",
        },
      });

      payment.cfPaymentSessionId = response.data?.payment_session_id || null;
      await payment.save();

      return res.status(201).json({
        status: "SUCCESS",
        message: "Payment order created",
        paymentId: payment._id,
        cfOrderId: payment.cfOrderId,
        paymentSessionId: payment.cfPaymentSessionId,
        amount: payment.amount,
        paymentStatus: payment.status,
      });
    } catch (cfError) {
      payment.status = "FAILED";
      payment.failureReason = cfError?.response?.data?.message || cfError.message;
      await payment.save();
      return res.status(502).json({
        status: "FAILED",
        message: "Cashfree order creation failed",
        error: payment.failureReason,
      });
    }
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to create payment", error: error.message });
  }
};

/**
 * @desc Phase 5 Step 22 — creates (or, on retry, returns the existing) a
 * Cashfree order for ONE milestone of an EXISTING Booking (Pay Advance 2 /
 * Pay Remaining, or any not-yet-Received milestone the vendor's package
 * configured). Unlike /token, this doesn't touch a CheckoutSession at all
 * — the Booking already exists; this just collects money against one of
 * its stored paymentMilestones entries. Customer-ownership-scoped, same
 * "exists but not yours" -> 404 convention as the rest of this codebase.
 */
export const createMilestonePayment = async (req, res) => {
  try {
    const { bookingId, milestoneId } = req.body;

    // Either the public "EVT…" id or the Mongo _id, like every other
    // customer booking route. A bare _id lookup cast "EVT…" to an ObjectId
    // and threw, so paying from the booking page always failed with a 500.
    const query = typeof bookingId === "string" ? bookingLookupQuery(bookingId, req.customer._id) : null;
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });
    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    if (["Cancelled", "Declined"].includes(booking.status)) {
      return res.status(410).json({ status: "FAILED", message: `This booking is ${booking.status.toLowerCase()} — no further payment is due` });
    }

    const milestone = booking.paymentMilestones.id(milestoneId);
    if (!milestone) return res.status(404).json({ status: "FAILED", message: "Milestone not found on this booking" });

    if (milestone.status === "Received") {
      return res.status(409).json({ status: "FAILED", message: "This milestone has already been paid" });
    }
    if (!milestone.amount || milestone.amount <= 0) {
      return res.status(400).json({ status: "FAILED", message: "This milestone has no amount due" });
    }

    // Not the payment that settles the package while an extra charge on the
    // event still waits for the customer's answer (extraChargeService.js).
    const group = await Booking.find({ ...eventGroupFilter(booking), customerId: req.customer._id });
    const blocked = pendingChargesGate(
      group.some((b) => String(b._id) === String(booking._id)) ? group : [...group, booking],
      new Map([[String(booking._id), new Set([String(milestone._id)])]])
    );
    if (blocked) {
      return res.status(blocked.status).json({ status: "FAILED", code: blocked.code, message: blocked.message, pendingCharges: blocked.count });
    }

    // Idempotency: same pattern as /token — a PENDING or PAID payment
    // already exists for this exact (booking, milestone), return it rather
    // than minting a second Cashfree order.
    const existingRaw = await Payment.findOne({
      bookingId: booking._id,
      milestoneId: milestone._id,
      status: { $in: ["PENDING", "PAID"] },
    }).sort({ createdAt: -1 });
    const reusable = existingRaw ? await reusableExistingPayment(existingRaw) : null;
    // A pending order for an amount the vendor has since changed must not be
    // reused: paying it would mark the milestone Received for the old amount.
    const existing =
      reusable && (reusable.status === "PAID" || Math.abs((reusable.amount || 0) - milestone.amount) < 0.01)
        ? reusable
        : null;
    if (existing) {
      return res.status(200).json({
        status: "SUCCESS",
        message: existing.status === "PAID" ? "This milestone is already paid" : "Reusing an existing pending payment",
        paymentId: existing._id,
        cfOrderId: existing.cfOrderId,
        paymentSessionId: existing.cfPaymentSessionId,
        amount: existing.amount,
        paymentStatus: existing.status,
      });
    }

    const cfOrderId = generatePaymentId();
    const idempotencyKey = `${booking._id}:${milestone._id}:${cfOrderId}`;

    // REWRITTEN 2026-08-27 — Booking.paymentMilestones[].type is gone
    // vendor-side (prod merge): the old strict Token/Advanced1/Advanced2/
    // FinalClearance enum was replaced by a free-text `title`, so there's
    // no more "FinalClearance" string to special-case into "Remaining" —
    // always "Milestone" now (Payment.js's paymentType enum still has
    // "Remaining" as an option; nothing currently produces it, which is
    // honest given there's no reliable signal left to distinguish "the
    // final one" from any other milestone by title alone).
    const payment = await Payment.create({
      bookingId: booking._id,
      milestoneId: milestone._id,
      customerId: req.customer._id,
      paymentType: "Milestone",
      milestoneLabel: milestone.title,
      amount: milestone.amount,
      cfOrderId,
      idempotencyKey,
      status: "PENDING",
    });

    const rawPhone = normalizePhone(booking.customer?.phone);
    const cashfreePhone = rawPhone ? rawPhone.slice(-10) : "0000000000";

    try {
      const response = await cashfree.PGCreateOrder({
        order_id: cfOrderId,
        order_amount: milestone.amount,
        order_currency: "INR",
        customer_details: {
          customer_id: req.customer.id,
          customer_phone: cashfreePhone,
          customer_email: booking.customer?.email || undefined,
          customer_name: booking.customer?.name || undefined,
        },
        order_meta: {
          return_url: buildPaymentReturnUrl(payment._id),
        },
        order_tags: {
          bookingId: String(booking._id),
          milestoneId: String(milestone._id),
          milestoneTitle: milestone.title,
          paymentType: payment.paymentType,
        },
      });

      payment.cfPaymentSessionId = response.data?.payment_session_id || null;
      await payment.save();

      return res.status(201).json({
        status: "SUCCESS",
        message: "Payment order created",
        paymentId: payment._id,
        cfOrderId: payment.cfOrderId,
        paymentSessionId: payment.cfPaymentSessionId,
        amount: payment.amount,
        paymentStatus: payment.status,
      });
    } catch (cfError) {
      payment.status = "FAILED";
      payment.failureReason = cfError?.response?.data?.message || cfError.message;
      await payment.save();
      return res.status(502).json({
        status: "FAILED",
        message: "Cashfree order creation failed",
        error: payment.failureReason,
      });
    }
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to create milestone payment", error: error.message });
  }
};

// "₹50,450.20" / "₹47,500" — the same exact-to-the-paisa form the customer pages show.
const formatInr = (n) => {
  const v = round2(n);
  const fractional = Math.round(v * 100) % 100 !== 0;
  return `₹${v.toLocaleString("en-IN", { minimumFractionDigits: fractional ? 2 : 0, maximumFractionDigits: 2 })}`;
};

// The most milestones one combined order may pay — far above any real event.
const MAX_COMBINED_ITEMS = 50;

const itemKey = (bookingId, milestoneId) => `${bookingId}:${milestoneId}`;

/**
 * @desc One Cashfree order for several payment milestones across the
 * bookings of ONE customer event — the Booking Details page's single "Pay"
 * for the whole event (customer redesign, 2026-12-03).
 * @route POST /api/customer/payments/event-milestones
 * @body { bookingId, milestones: [{ bookingId, milestoneId }] }
 *
 * `bookingId` is the booking the page was opened with; it picks the event
 * group (Booking.eventGroupFilter). Every listed milestone must be on a
 * booking of that same group owned by this customer, not Cancelled or
 * Declined, not already Received, and have an amount. The client never
 * sends amounts — the order is priced from the stored milestones, and each
 * item's price is frozen on the Payment so the webhook credits exactly what
 * was charged.
 *
 * Idempotent like /milestone: a still-usable PENDING (or PAID) combined
 * order for exactly the same milestones at exactly the same amounts is
 * returned instead of minting a second one.
 */
export const createEventMilestonePayment = async (req, res) => {
  try {
    const { bookingId, milestones, expectedAmount } = req.body;

    const query = bookingLookupQuery(bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });
    const focal = await Booking.findOne(query);
    if (!focal) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    const wanted = new Map();
    for (const m of milestones) wanted.set(itemKey(m.bookingId, m.milestoneId), m);
    if (wanted.size !== milestones.length) {
      return res.status(400).json({ status: "FAILED", message: "The same milestone is listed twice" });
    }
    if (wanted.size > MAX_COMBINED_ITEMS) {
      return res.status(400).json({ status: "FAILED", message: `At most ${MAX_COMBINED_ITEMS} milestones can be paid at once` });
    }

    // The whole group, scoped to this customer twice over (see getBookingGroup).
    const group = await Booking.find({ ...eventGroupFilter(focal), customerId: req.customer._id });
    const byAnyId = new Map();
    for (const b of group) {
      byAnyId.set(String(b._id), b);
      byAnyId.set(b.bookingId, b);
    }

    const items = [];
    for (const m of milestones) {
      const booking = byAnyId.get(String(m.bookingId));
      if (!booking) {
        return res.status(404).json({ status: "FAILED", message: `Booking ${m.bookingId} is not part of this event` });
      }
      if (["Cancelled", "Declined"].includes(booking.status)) {
        return res.status(410).json({ status: "FAILED", message: `Booking ${booking.bookingId} is ${booking.status.toLowerCase()} — no further payment is due on it` });
      }
      const milestone = booking.paymentMilestones.id(m.milestoneId);
      if (!milestone) {
        return res.status(404).json({ status: "FAILED", message: `Milestone not found on booking ${booking.bookingId}` });
      }
      if (milestone.status === "Received") {
        return res.status(409).json({ status: "FAILED", code: "ALREADY_PAID", message: `"${milestone.title}" on booking ${booking.bookingId} is already paid` });
      }
      if (!milestone.amount || milestone.amount <= 0) {
        return res.status(400).json({ status: "FAILED", message: `"${milestone.title}" on booking ${booking.bookingId} has no amount due` });
      }
      items.push({
        bookingId: String(booking._id),
        milestoneId: String(milestone._id),
        title: milestone.title,
        amount: round2(milestone.amount),
      });
    }
    // Not the payment that settles a package while an extra charge on the
    // event still waits for the customer's answer (extraChargeService.js).
    const orderByBooking = new Map();
    for (const item of items) {
      if (!orderByBooking.has(item.bookingId)) orderByBooking.set(item.bookingId, new Set());
      orderByBooking.get(item.bookingId).add(item.milestoneId);
    }
    const blocked = pendingChargesGate(group, orderByBooking);
    if (blocked) {
      return res.status(blocked.status).json({ status: "FAILED", code: blocked.code, message: blocked.message, pendingCharges: blocked.count });
    }

    // A stable order makes the reuse check below independent of how the
    // client happened to list them.
    items.sort((a, b) => itemKey(a.bookingId, a.milestoneId).localeCompare(itemKey(b.bookingId, b.milestoneId)));
    const amount = round2(items.reduce((sum, i) => sum + i.amount, 0));
    const signature = items.map((i) => `${itemKey(i.bookingId, i.milestoneId)}=${i.amount}`).join("|");

    // Never charge a figure the customer wasn't shown.
    if (expectedAmount != null && Math.abs(round2(expectedAmount) - amount) >= 0.01) {
      return res.status(409).json({
        status: "FAILED",
        code: "AMOUNT_CHANGED",
        message: `This payment is now ${formatInr(amount)}, not ${formatInr(expectedAmount)}`,
        amount,
      });
    }

    const candidates = await Payment.find({
      customerId: req.customer._id,
      paymentType: "Combined",
      status: { $in: ["PENDING", "PAID"] },
      "items.bookingId": items[0].bookingId,
    }).sort({ createdAt: -1 });
    const sameOrder = candidates.find(
      (p) => p.items.map((i) => `${itemKey(i.bookingId, i.milestoneId)}=${i.amount}`).join("|") === signature
    );
    const existing = sameOrder ? await reusableExistingPayment(sameOrder) : null;
    if (existing) {
      return res.status(200).json({
        status: "SUCCESS",
        message: existing.status === "PAID" ? "These milestones are already paid" : "Reusing an existing pending payment",
        paymentId: existing._id,
        cfOrderId: existing.cfOrderId,
        paymentSessionId: existing.cfPaymentSessionId,
        amount: existing.amount,
        paymentStatus: existing.status,
      });
    }

    const cfOrderId = generatePaymentId();
    const label = items.length === 1 ? items[0].title : `${items.length} payments for your event`;
    const payment = await Payment.create({
      customerId: req.customer._id,
      paymentType: "Combined",
      milestoneLabel: label,
      eventGroupId: focal.eventGroupId ?? null,
      items,
      amount,
      cfOrderId,
      idempotencyKey: `combined:${String(focal._id)}:${cfOrderId}`,
      status: "PENDING",
    });

    const rawPhone = normalizePhone(focal.customer?.phone);
    try {
      const response = await cashfree.PGCreateOrder({
        order_id: cfOrderId,
        order_amount: amount,
        order_currency: "INR",
        customer_details: {
          customer_id: req.customer.id,
          customer_phone: rawPhone ? rawPhone.slice(-10) : "0000000000",
          customer_email: focal.customer?.email || undefined,
          customer_name: focal.customer?.name || undefined,
        },
        order_meta: { return_url: buildPaymentReturnUrl(payment._id) },
        // Cashfree caps tag values, so the per-booking detail lives on the
        // Payment, not here.
        order_tags: {
          paymentType: "Combined",
          bookingId: String(focal._id),
          itemCount: String(items.length),
        },
      });

      payment.cfPaymentSessionId = response.data?.payment_session_id || null;
      await payment.save();

      return res.status(201).json({
        status: "SUCCESS",
        message: "Payment order created",
        paymentId: payment._id,
        cfOrderId: payment.cfOrderId,
        paymentSessionId: payment.cfPaymentSessionId,
        amount: payment.amount,
        paymentStatus: payment.status,
      });
    } catch (cfError) {
      payment.status = "FAILED";
      payment.failureReason = cfError?.response?.data?.message || cfError.message;
      await payment.save();
      return res.status(502).json({ status: "FAILED", message: "Cashfree order creation failed", error: payment.failureReason });
    }
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to create the event payment", error: error.message });
  }
};

/**
 * @desc Cashfree webhook receiver — PUBLIC (Cashfree calls this directly,
 * no customer session). Verifies the signature cryptographically before
 * touching anything, then re-confirms with Cashfree's own PGFetchOrder
 * rather than trusting the webhook payload alone (defense in depth beyond
 * what V1 did). Idempotent — a duplicate/retried webhook delivery for a
 * payment already in a terminal state (PAID/FAILED) is acknowledged
 * without reprocessing.
 */
export const handleCashfreeWebhook = async (req, res) => {
  try {
    const timestamp = req.headers["x-webhook-timestamp"];
    const signature = req.headers["x-webhook-signature"];
    const rawBody = req.rawBody ? req.rawBody.toString("utf8") : null;

    if (!isValidWebhookSignature(rawBody, timestamp, signature)) {
      console.warn("[cashfree webhook] Invalid or missing signature — rejected");
      return res.status(400).json({ status: "FAILED", message: "Invalid webhook signature" });
    }

    const { type, data } = req.body || {};
    const cfOrderId = data?.order?.order_id;
    if (!cfOrderId) {
      // Nothing to correlate this event to — ack anyway so Cashfree
      // doesn't keep retrying a payload we can never act on.
      return res.status(200).json({ status: "SUCCESS", message: "Acknowledged (no order_id in payload)" });
    }

    const payment = await Payment.findOne({ cfOrderId });
    if (!payment) {
      console.warn(`[cashfree webhook] No Payment found for cfOrderId ${cfOrderId} — acknowledged, not processed`);
      return res.status(200).json({ status: "SUCCESS", message: "Acknowledged (unknown order)" });
    }

    payment.webhookEvents.push({ type, cfPaymentStatus: data?.payment?.payment_status || null });

    if (["PAID", "FAILED"].includes(payment.status)) {
      // Already in a terminal state — a Cashfree webhook retry lands here
      // harmlessly rather than reprocessing (e.g. double-crediting). A PAID
      // payment that was never applied to its booking is the exception: the
      // earlier attempt failed after marking it paid, so apply it now.
      await payment.save();
      if (payment.status === "PAID") await reconcilePayment(payment);
      return res.status(200).json({ status: "SUCCESS", message: "Acknowledged (already processed)" });
    }

    // Never trust the webhook body's own status claim as final — re-fetch
    // the order directly from Cashfree, same as V1's (correctly-built)
    // customer-triggered verifyCustomerPayment did, just applied here to
    // the webhook path too, which V1 did not do.
    const orderResponse = await cashfree.PGFetchOrder(cfOrderId);
    const orderStatus = orderResponse?.data?.order_status;

    if (orderStatus === "PAID") {
      payment.status = "PAID";
      payment.paidAt = new Date();
      await payment.save();

      await applyPaidPayment(payment);
      // Cashfree confirmed it (PGFetchOrder above). Keyed by payment, so the
      // status poll confirming the same payment adds nothing.
      customerWhatsApp.paymentSucceeded(payment);
    } else if (["EXPIRED", "TERMINATED", "TERMINATION_REQUESTED"].includes(orderStatus) || type === "PAYMENT_FAILED_WEBHOOK") {
      payment.status = "FAILED";
      payment.failureReason = `Cashfree order status: ${orderStatus || "unknown"}`;
      await payment.save();
      customerWhatsApp.paymentFailed(payment);
    } else {
      // Still pending/active on Cashfree's side (e.g. USER_DROPPED without
      // a final failure yet) — leave PENDING, just record the event.
      await payment.save();
    }

    return res.status(200).json({ status: "SUCCESS", message: "Webhook processed" });
  } catch (error) {
    console.error("[cashfree webhook] Processing error:", error);
    // Still 200 — a 5xx here just causes Cashfree to retry the same event
    // indefinitely; the error is already logged for investigation.
    return res.status(200).json({ status: "ERROR", message: "Webhook received but processing failed", error: error.message });
  }
};

/**
 * @desc Get a payment's current status — for the frontend's "Awaiting
 * confirmation" polling (final BRD Section 11: 5-minute poll while
 * pending). If still PENDING, actively re-checks with Cashfree before
 * responding, covering the "webhook delayed" edge case (Section 19)
 * without needing a queue/cron for this.
 */
export const getPaymentStatus = async (req, res) => {
  try {
    const { paymentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ status: "FAILED", message: "Invalid paymentId" });
    }

    const payment = await Payment.findOne({ _id: paymentId, customerId: req.customer._id });
    if (!payment) return res.status(404).json({ status: "FAILED", message: "Payment not found" });

    if (payment.status === "PAID" && !payment.bookingCreated && !payment.applyOutcome) {
      // Paid, but applying it to the booking failed earlier — try again.
      try {
        await reconcilePayment(payment);
      } catch (applyError) {
        console.error(`[getPaymentStatus] Re-applying paid payment ${payment._id} failed:`, applyError);
      }
    }

    if (payment.status === "PENDING") {
      try {
        const orderResponse = await cashfree.PGFetchOrder(payment.cfOrderId);
        const orderStatus = orderResponse?.data?.order_status;
        if (orderStatus === "PAID") {
          payment.status = "PAID";
          payment.paidAt = new Date();
          await payment.save();

          await applyPaidPayment(payment);
          customerWhatsApp.paymentSucceeded(payment);
        } else if (["EXPIRED", "TERMINATED", "TERMINATION_REQUESTED"].includes(orderStatus)) {
          payment.status = "FAILED";
          payment.failureReason = `Cashfree order status: ${orderStatus}`;
          await payment.save();
          customerWhatsApp.paymentFailed(payment);
        } else if (orderStatus === "ACTIVE") {
          // The customer came back from Cashfree but the order is still open:
          // either a payment is genuinely in flight (UPI collect awaiting
          // approval), or they closed/cancelled the Cashfree page without
          // paying. Cashfree never moves an abandoned order off ACTIVE, so
          // without this the return page polled "pending" until it timed out.
          // Look at the order's payment attempts: if none is succeeding or
          // still pending, the customer cancelled.
          const attemptsResponse = await cashfree.PGOrderFetchPayments(payment.cfOrderId);
          const attempts = Array.isArray(attemptsResponse?.data) ? attemptsResponse.data : [];
          const inFlight = attempts.some((a) => ["SUCCESS", "PENDING"].includes(a.payment_status));
          if (!inFlight) {
            payment.status = "CANCELLED";
            payment.failureReason = "Payment was cancelled before it was completed";
            await payment.save();
          }
        }
      } catch (cfError) {
        // Don't fail the whole status check just because the live re-check
        // errored — the customer still gets whatever we last knew.
        console.warn(`[getPaymentStatus] Cashfree re-check failed for ${payment.cfOrderId}:`, cfError.message);
      }
    }

    return res.status(200).json({
      status: "SUCCESS",
      paymentId: payment._id,
      checkoutSessionId: payment.checkoutSessionId,
      // A Combined payment has no single booking: the first one it paid,
      // so the return page can go back to that event's Booking Details.
      bookingId: payment.bookingId ?? payment.items?.[0]?.bookingId ?? null,
      // Populated once createBookingsFromCheckoutSession has actually run
      // (webhook or the live-recheck above, whichever fires first) — see
      // Payment.js's own comment. Empty array until then; the frontend's
      // payment-return page should keep polling this endpoint until either
      // paymentStatus is a terminal value OR bookingIds is non-empty.
      bookingIds: payment.createdBookingIds || [],
      milestoneLabel: payment.milestoneLabel,
      paymentType: payment.paymentType,
      amount: payment.amount,
      paymentStatus: payment.status,
      failureReason: payment.failureReason,
      paidAt: payment.paidAt,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch payment status", error: error.message });
  }
};

/**
 * @desc Phase 4 Step 19's "(or no-upfront flow)" — confirms a checkout
 * session directly, with NO Cashfree charge, when every selected line
 * resolved to a Free (no-advance) package. Still creates a real $0
 * Payment record (immediately marked PAID) rather than a special
 * "bookings with no payment record" code path elsewhere in the system —
 * one consistent trail for every booking's origin, paid-for-real or not.
 * Rejects (400) if ANY line actually requires a token amount — that must
 * go through POST /token instead, never silently skipped here.
 */
export const confirmFreeCheckout = async (req, res) => {
  try {
    const { checkoutSessionId } = req.body;

    const session = await CheckoutSession.findOne({ _id: checkoutSessionId, customerId: req.customer._id });
    if (!session) return res.status(404).json({ status: "FAILED", message: "Checkout session not found" });

    if (session.status === "Active" && session.expiresAt < new Date()) {
      session.status = "Expired";
      await session.save();
    }
    if (session.status !== "Active") {
      return res.status(410).json({ status: "FAILED", message: `This checkout session is ${session.status.toLowerCase()} — start a new one` });
    }

    const contact = computeContactValidation(session.contactDetails, req.customer);
    const lines = computeLinesValidation(session.lines);
    if (!contact.valid || !lines.valid) {
      return res.status(400).json({ status: "FAILED", message: "Checkout session is not ready to confirm", validation: { contact, lines } });
    }

    const stale = await staleQuoteResponse(session);
    if (stale) return res.status(409).json(stale);
    const quote = session.lockedQuote;
    if (!quote || !quote.allTokensConfigured || quote.tokenAmountTotal !== 0) {
      return res.status(400).json({
        status: "FAILED",
        message:
          "This session requires a real payment — one or more lines have a non-zero token amount. Use POST /api/customer/payments/token instead.",
      });
    }

    const payment = await Payment.create({
      checkoutSessionId: session._id,
      customerId: req.customer._id,
      paymentType: "Token",
      amount: 0,
      cfOrderId: generatePaymentId(), // no real Cashfree order exists — still unique, kept for schema consistency
      idempotencyKey: `${session._id}:Token:free`,
      status: "PAID",
      paidAt: new Date(),
    });

    session.status = "Completed";
    await session.save();

    const bookingIds = await createBookingsFromCheckoutSession(session, payment);

    return res.status(201).json({
      status: "SUCCESS",
      message: "Checkout confirmed with no payment required",
      paymentId: payment._id,
      bookingIds,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ status: "FAILED", message: "This session has already been confirmed" });
    }
    return res.status(500).json({ status: "ERROR", message: "Failed to confirm checkout", error: error.message });
  }
};

/**
 * @desc POST /api/customer/payments/confirm-offline — added 2026-08-27 per
 * a product decision relayed by the frontend team: in-app payment
 * collection is gone for this flow, so "Continue to Payment" needs a way
 * to create a real Booking without a real Cashfree charge, for ANY amount
 * (not just a zero-token quote — that case is confirmFreeCheckout above,
 * left untouched/still valid for a genuinely Free package).
 *
 * Same "Validation before Continue" checks as confirmFreeCheckout/
 * createTokenPayment (never trust the frontend enforced them), but does
 * NOT require the quote's token amount to be zero. Creates a real Payment
 * record (immediately PAID, no Cashfree order — same "still a real audit
 * trail, not a special no-payment code path" reasoning confirmFreeCheckout
 * already uses for its ₹0 case) for the FULL grandTotal, then creates the
 * Booking(s) via createBookingsFromCheckoutSession's new assumeFullyPaid
 * option — every line marked FullPaid, every milestone Received, since
 * there's no real per-milestone payment tracking for an off-platform
 * booking and pretending otherwise would be guessing.
 */
export const confirmOfflineCheckout = async (req, res) => {
  try {
    const { checkoutSessionId } = req.body;

    const session = await CheckoutSession.findOne({ _id: checkoutSessionId, customerId: req.customer._id });
    if (!session) return res.status(404).json({ status: "FAILED", message: "Checkout session not found" });

    if (session.status === "Active" && session.expiresAt < new Date()) {
      session.status = "Expired";
      await session.save();
    }
    if (session.status !== "Active") {
      return res.status(410).json({ status: "FAILED", message: `This checkout session is ${session.status.toLowerCase()} — start a new one` });
    }

    const contact = computeContactValidation(session.contactDetails, req.customer);
    const lines = computeLinesValidation(session.lines);
    if (!contact.valid || !lines.valid) {
      return res.status(400).json({ status: "FAILED", message: "Checkout session is not ready to confirm", validation: { contact, lines } });
    }

    const quote = session.lockedQuote;
    if (!quote) {
      return res.status(400).json({ status: "FAILED", message: "This session has no locked quote yet — add at least one line first" });
    }
    const stale = await staleQuoteResponse(session);
    if (stale) return res.status(409).json(stale);

    // Idempotency — same pattern/limitation as confirmFreeCheckout above:
    // idempotencyKey has a unique index, so a retry hits the 11000 catch
    // below and 409s rather than double-confirming. Not attempting to
    // re-derive bookingIds on that path (same as confirmFreeCheckout
    // doesn't either) — Booking has no field linking back to which
    // Payment/CheckoutSession created it, so there's no reliable way to
    // look them back up; the frontend already has session._id at that
    // point and can re-fetch the session/bookings a different way if
    // it ever needs to recover from a retry.
    const payment = await Payment.create({
      checkoutSessionId: session._id,
      customerId: req.customer._id,
      paymentType: "Token",
      amount: quote.grandTotal || 0,
      cfOrderId: generatePaymentId(), // no real Cashfree order — off-platform payment, kept for schema consistency/audit trail
      idempotencyKey: `${session._id}:Token:offline`,
      status: "PAID",
      paidAt: new Date(),
    });

    session.status = "Completed";
    await session.save();

    const bookingIds = await createBookingsFromCheckoutSession(session, payment, { assumeFullyPaid: true });

    return res.status(201).json({
      status: "SUCCESS",
      message: "Checkout confirmed — payment collected off-platform",
      paymentId: payment._id,
      bookingIds,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ status: "FAILED", message: "This session has already been confirmed" });
    }
    return res.status(500).json({ status: "ERROR", message: "Failed to confirm checkout", error: error.message });
  }
};
