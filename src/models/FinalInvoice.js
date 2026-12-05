import mongoose from "mongoose";
import { generateISTId } from "../utils/idGenerator.js";

/**
 * The FINAL invoice of a booking, issued once it is fully paid (final bill,
 * PM 2026-12-05): the package as priced, every approved extra charge, the
 * Eventory service fee, any round-off, and every payment — it reconciles
 * to exactly what the customer paid.
 *
 * Its own collection, so the earlier (provisional) Invoice — one per
 * booking, frozen at its first download — stays as the record it was, and
 * its unique index needs no migration. A later extra charge paid after this
 * was issued gets a new revision; older revisions are kept.
 */
const LineSchema = new mongoose.Schema(
  {
    label: { type: String, required: true },
    amount: { type: Number, required: true },
    type: { type: String, enum: ["Base", "Addon", "Extra", "Fee", "Discount", "Tax", "ServiceFee", "RoundOff"], required: true },
  },
  { _id: false }
);

const PaymentLineSchema = new mongoose.Schema(
  {
    label: { type: String, required: true },
    amount: { type: Number, required: true },
    paidOn: { type: Date, default: null },
  },
  { _id: false }
);

const FinalInvoiceSchema = new mongoose.Schema(
  {
    invoiceNumber: { type: String, required: true, unique: true, default: () => generateISTId("INV") },
    bookingId: { type: String, ref: "Booking", required: true, index: true }, // Booking._id
    bookingRef: { type: String, default: null }, // "EVT…"
    revision: { type: Number, default: 1 },
    customerId: { type: String, ref: "Customer", required: true, index: true },
    vendorId: { type: String, required: true },

    customerSnapshot: { name: String, phone: String, email: String },
    vendorSnapshot: { pocName: String, city: String },
    packageSnapshot: { name: String, vendorType: String },

    lineItems: { type: [LineSchema], default: [] },
    packageTotal: { type: Number, default: 0 }, // package incl. its GST and approved extras
    taxAmount: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    extrasTotal: { type: Number, default: 0 }, // approved extra charges incl. GST
    serviceFee: { type: Number, default: 0 },
    roundOff: { type: Number, default: 0 },
    totalAmount: { type: Number, required: true }, // = totalReceived: it's issued fully paid
    payments: { type: [PaymentLineSchema], default: [] },
    totalReceived: { type: Number, required: true },
    amountDue: { type: Number, default: 0 },

    eventDate: { type: Date, default: null },
    issuedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: "final_invoices" }
);

FinalInvoiceSchema.index({ bookingId: 1, revision: -1 });

export default mongoose.model("FinalInvoice", FinalInvoiceSchema);
