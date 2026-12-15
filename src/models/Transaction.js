import mongoose from "mongoose";
import { generateISTId } from "../utils/idGenerator.js";

const TransactionSchema = new mongoose.Schema(
  {
    transactionId: {
      type: String,
      unique: true,
      required: true,
      default: () => generateISTId("TXN"),
      index: true,
    },
    vendorId: {
      type: String,
      ref: "Vendor",
      required: true,
      index: true,
    },
    bookingId: {
      type: String,
      ref: "Booking",
      // Not required — a payout settled from the business admin portal
      // isn't necessarily tied to one specific booking (e.g. a catch-up/
      // ad-hoc payment), unlike the per-milestone due record this app
      // writes itself (vendorPayoutService.js), which always has one.
      default: null,
    },

    // Denormalized for quick listing
    customerName: {
      type: String,
      default: null,
    },
    eventDate: {
      type: Date,
      default: null,
    },

    // Payment details — the milestone's title as the vendor wrote it.
    milestoneTitle: {
      type: String,
      default: "Manual Payout",
    },
    amount: {
      type: Number,
      required: true,
    },
    status: {
      type: String,
      enum: ["Received", "Pending", "PaymentDue"],
      default: "Received",
    },
    // Policy V2 Ledger Discrimination: keeps Unearned Advance Recovery and
    // S1-S4 Failure Liability strictly separate in vendor ledgers.
    entryType: {
      type: String,
      enum: [
        "MILESTONE_PAYOUT",
        "CANCELLATION_ENTITLEMENT",
        "ADVANCE_RECOVERY",
        "FAILURE_LIABILITY",
        "REPLACEMENT_CREDIT",
      ],
      default: "MILESTONE_PAYOUT",
      index: true,
    },
    direction: {
      type: String,
      enum: ["CREDIT", "DEBIT"],
      default: "CREDIT",
    },
    caseReferenceId: { type: String, default: null },
    settledAgainstTransactionId: { type: String, default: null },
    receivedDate: {
      type: Date,
      default: null,
    },
    // `amount` above is the SUGGESTED net amount owed to the vendor
    // (grossAmount - commission - gstOnCommission), not the customer's
    // gross milestone payment — a due record is self-describing without
    // needing the Booking looked up again. See vendorPayoutService.js.
    // This app only ever writes these as "PaymentDue" (never fires a real
    // transfer); the business admin portal is the one that approves a
    // payout and is expected to write the transfer/settlement fields below
    // back into this same collection once it does.
    grossAmount: { type: Number, default: null },
    commission: { type: Number, default: null },
    commissionRatePercent: { type: Number, default: null },
    gstOnCommission: { type: Number, default: null },
    // TCS withheld for GST-registered vendors (PRD §15.3), and the rule
    // version the commission came from (null on pre-engine records).
    tcs: { type: Number, default: null },
    // The part of grossAmount that is the vendor's own invoice value — the
    // final milestone also carries the Eventory Service Fee, which is not.
    vendorGrossAmount: { type: Number, default: null },
    pricingRuleVersion: { type: String, default: null },
    // Set when the payment was towards an event-day extra charge
    // (Booking.extraCharges). Those are split on their own terms and are
    // kept out of the package's running totals — see vendorPayoutService.js.
    extraChargeId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // Cashfree Payouts transfer reference — set by the business admin
    // portal once it actually fires a transfer; null while a record is
    // still "PaymentDue".
    transferId: { type: String, default: null },
    cfTransferStatus: { type: String, default: null },
    transferMode: { type: String, default: null },
    // Set on a "PaymentDue" record once a payout from the business admin
    // portal explicitly settles it — links the due record to the
    // transferId that actually paid it, without forcing the paid amount to
    // equal this due record's suggested amount (partial/combined
    // settlements are the portal's call, not enforced here).
    settledByTransferId: { type: String, default: null },
    // Set when the vendor's account is purged. Financial records are retained
    // and anonymised rather than deleted.
    vendorDeleted: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

// Indexes for earnings queries
TransactionSchema.index({ vendorId: 1, createdAt: -1 });
TransactionSchema.index({ vendorId: 1, status: 1 });
TransactionSchema.index({ bookingId: 1 });

export default mongoose.model("Transaction", TransactionSchema);
