import mongoose from "mongoose";

/**
 * A Cashfree Payment Gateway order tied to a CheckoutSession — Phase 4 Step
 * 18. This is the model PART 1 originally flagged as entirely missing
 * ("MODELS THAT DO NOT EXIST AT ALL: ... Payment/Order (Cashfree)").
 *
 * paymentType is broader than what Step 18 actually exercises (only
 * "Token", per the final BRD's token-first model) — Milestone/Remaining
 * are included now so Phase 5 Step 22 ("Pay-milestone endpoint") can reuse
 * this exact model/order-creation flow instead of building a parallel one
 * later.
 *
 * status is SERVER-AUTHORITATIVE ONLY: the client never marks a payment
 * paid — only the webhook handler (customerPaymentController.js), itself
 * re-verified against Cashfree's own PGFetchOrder before trusting it, ever
 * transitions status away from PENDING. Matches the final BRD's own rule
 * (Section 11) plus this codebase's own extension of it (re-verify with
 * Cashfree's API, don't trust the webhook payload alone).
 *
 * bookingCreated stays false here — Step 18 does NOT create a Booking on
 * payment success, that's explicitly Step 19's job. It's a placeholder
 * flag for Step 19 to flip (idempotently — checked before creating a
 * Booking) so a webhook retry can never create two Bookings for the same
 * successful payment.
 *
 * Step 22 (Pay-milestone endpoint) exercises paymentType:"Milestone" for
 * the first time: a milestone payment pays down an EXISTING Booking (Pay
 * Advance 2 / Pay Remaining), not a CheckoutSession creating a new one —
 * so checkoutSessionId is relaxed to optional and bookingId/milestoneId
 * are added, set only on this path. Kept on this same model/collection
 * rather than a parallel one, per this comment's own original plan above.
 */
const WebhookEventSchema = new mongoose.Schema(
  {
    type: { type: String, required: true }, // e.g. PAYMENT_SUCCESS_WEBHOOK
    cfPaymentStatus: { type: String, default: null },
    receivedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

/**
 * The team's record of settling a paid amount that could not be credited to
 * a milestone (a double payment, or a milestone that no longer exists).
 * Nothing here moves money: the refund itself is made in Cashfree and its
 * reference noted. Written once.
 */
const SettlementSchema = new mongoose.Schema(
  {
    // refunded           — returned to the customer (reference = Cashfree refund id)
    // credited_manually  — applied by hand to another instalment
    // no_action          — nothing owed after checking (note says why)
    action: { type: String, enum: ["refunded", "credited_manually", "no_action"], required: true },
    reference: { type: String, default: null },
    note: { type: String, required: true },
    by: { type: String, default: null }, // admin name, self-declared until admin login exists
    at: { type: Date, required: true },
  },
  { _id: false }
);

const PaymentSchema = new mongoose.Schema(
  {
    // Required for the checkout-time "Token" flow; null for a Step 22
    // milestone payment, which pays down an existing Booking instead
    // (bookingId/milestoneId below), not a CheckoutSession.
    checkoutSessionId: { type: String, ref: "CheckoutSession", default: null, index: true },
    customerId: { type: String, ref: "Customer", required: true, index: true },

    // "Combined" (2026-12-03): one Cashfree order paying several milestones
    // across the bookings of ONE customer event — see `items` below.
    paymentType: { type: String, enum: ["Token", "Remaining", "Milestone", "Combined"], required: true },
    milestoneLabel: { type: String, default: null }, // set only when paymentType:"Milestone"/"Remaining"

    // Step 22 only — which existing Booking (and which of its
    // paymentMilestones subdocuments) this payment is for. Null for the
    // checkout-time "Token" flow, which has no Booking yet at payment time.
    bookingId: { type: String, ref: "Booking", default: null, index: true },
    milestoneId: { type: String, default: null }, // Booking.paymentMilestones[]._id

    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: "INR" },

    // Our own generated id, sent to Cashfree AS the order_id — Cashfree
    // never generates this, we do (generatePaymentId(), already in
    // utils/generateId.js, ported from V1).
    cfOrderId: { type: String, required: true, unique: true },
    cfPaymentSessionId: { type: String, default: null }, // handed to the frontend's Cashfree Checkout SDK

    // Prevents a retried/duplicated "create payment" request from minting a
    // second Cashfree order for the same intent — see
    // customerPaymentController.js's idempotency check, which looks this
    // up BEFORE calling Cashfree at all.
    idempotencyKey: { type: String, required: true, unique: true },

    status: { type: String, enum: ["PENDING", "PAID", "FAILED", "EXPIRED", "CANCELLED"], default: "PENDING", index: true },
    failureReason: { type: String, default: null },
    paidAt: { type: Date, default: null },

    webhookEvents: { type: [WebhookEventSchema], default: [] },

    // Step 19's flag, not used here — see the model comment above.
    bookingCreated: { type: Boolean, default: false },

    // Added 2026-08-27 (real Cashfree redirect integration): which real
    // Booking(s) this Token payment created — a checkout-time payment can
    // create MULTIPLE bookings (one per vendor line), unlike bookingId
    // above (Step 22 milestone payments, always exactly one EXISTING
    // booking). Set by bookingCreationService.js's
    // createBookingsFromCheckoutSession, same call for every path that
    // creates bookings (webhook, status-poll live-recheck, confirm-free,
    // confirm-offline) — lets GET /:paymentId (and anything else reading a
    // Payment) tell the frontend which booking(s) resulted, which it needs
    // after a Cashfree redirect since the browser only comes back with a
    // paymentId, not booking data.
    createdBookingIds: { type: [{ type: String, ref: "Booking" }], default: [] },

    // ─── Combined event payment (paymentType "Combined") ───
    // POST /api/customer/payments/event-milestones: the Booking Details
    // page's one "Pay" for the whole event. bookingId/milestoneId above stay
    // null; instead every milestone this order pays is listed here with the
    // amount it was priced at when the order was made. All bookings share
    // eventGroupId (Booking.eventGroupFilter). `appliedAt` is stamped per
    // item once the PAID order has been credited to that booking, so a
    // webhook retry, or the status poll racing the webhook, can never
    // credit the same milestone twice. bookingCreated flips true once every
    // item is applied.
    // A single-milestone payment ("Milestone"/"Remaining") that could not be
    // credited: its milestone was already paid some other way (the customer
    // paid twice and is owed this amount) or no longer exists. null when it
    // was credited (bookingCreated) or hasn't been applied yet.
    applyOutcome: { type: String, enum: ["already_paid", "missing", null], default: null },
    settlement: { type: SettlementSchema, default: null },

    eventGroupId: { type: String, default: null, index: true },
    items: {
      type: [
        new mongoose.Schema(
          {
            bookingId: { type: String, ref: "Booking", required: true }, // Booking._id
            milestoneId: { type: String, required: true },
            title: { type: String, default: null },
            amount: { type: Number, required: true, min: 0 },
            appliedAt: { type: Date, default: null },
            // Set with appliedAt — see applyCombinedPaymentToBookings.
            outcome: { type: String, enum: ["credited", "already_paid", "missing", "error", null], default: null },
            // How the team settled an outcome other than "credited" — see
            // GET /api/admin/payments/needs-settlement.
            settlement: { type: SettlementSchema, default: null },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: "customer_payments",
  }
);

export default mongoose.model("Payment", PaymentSchema);
