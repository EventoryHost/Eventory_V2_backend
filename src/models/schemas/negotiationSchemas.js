import mongoose from "mongoose";

/**
 * The negotiation surface shared by bookings and enquiries.
 *
 * A booking and an enquiry differ in when money changes hands, not in what is
 * being agreed: the same package snapshot, the same requested additions and
 * removals, the same cumulative pricing rows, the same instalment plan. Keeping
 * one definition is what makes converting an enquiry into a booking lossless.
 */

export const MILESTONE_STATUSES = ["Pending", "PaymentDue", "Received"];

export const CHANGE_TYPES = ["Add", "Remove"];

export const ITEM_KINDS = ["Item", "Addon"];

export const CHANGE_REQUEST_STATUSES = ["Pending", "Accepted", "Rejected"];

/** The package exactly as it was quoted, frozen at the moment of agreement. */
export const PackageSnapshotSchema = new mongoose.Schema(
  {
    name: { type: String, immutable: true },
    price: { type: Number, immutable: true },
    image: { type: String, immutable: true },
    vendorType: { type: String, immutable: true },
    variantType: { type: String, immutable: true },
    gstRatePercent: { type: Number, immutable: true, default: null },
    gstInclusive: { type: Boolean, immutable: true, default: false },
    // Vendor-type-specific step-2 payload (spaces, setups, menus, items…).
    deliverables: {
      type: mongoose.Schema.Types.Mixed,
      immutable: true,
      default: null,
    },
  },
  { _id: false }
);

/**
 * One customer-requested addition or removal, and the vendor's decision on it.
 * `category` plus `item` locate the deliverable inside the package snapshot, so
 * a request always refers to something the customer was actually quoted.
 */
export const ChangeRequestSchema = new mongoose.Schema(
  {
    changeType: { type: String, enum: CHANGE_TYPES, required: true },
    itemKind: { type: String, enum: ITEM_KINDS, default: "Item" },
    category: { type: String, required: true, trim: true },
    item: { type: String, required: true, trim: true },
    qty: { type: Number, default: 1, min: 1 },
    status: {
      type: String,
      enum: CHANGE_REQUEST_STATUSES,
      default: "Pending",
    },
    requestedAt: { type: Date, default: Date.now },
    respondedAt: { type: Date, default: null },
    // The vendor's optional reason when rejecting, shown to the customer on
    // Review Proposal. Cleared when the decision moves off Rejected.
    vendorNote: { type: String, default: null, trim: true, maxlength: 500 },
  },
  { _id: true }
);

/**
 * Vendor-authored pricing. One cumulative figure per breakdown row — the
 * vendor prices the whole set of additions, not each item — plus the discount
 * and tax rate. Every row of the pricing breakdown comes from here; see
 * `utils/pricingBreakdown.js`.
 *
 * All amounts are positive magnitudes. The breakdown applies the sign.
 */
export const PricingSchema = new mongoose.Schema(
  {
    // Overrides packageSnapshot.price when the price was negotiated separately.
    basePrice: { type: Number, default: null },

    itemsAdded: { type: Number, default: 0, min: 0 },
    // Items swapped in for ones the package listed — priced and taxed exactly
    // like itemsAdded, shown as its own breakdown row.
    substituteItemsAdded: { type: Number, default: 0, min: 0 },
    addonsAdded: { type: Number, default: 0, min: 0 },

    itemsRemoved: { type: Number, default: 0, min: 0 },
    addonsRemoved: { type: Number, default: 0, min: 0 },

    // Last-moment extra charges (added 2026-10-13), shown to the customer as
    // their own breakdown row under this label and merged into the final
    // unpaid milestone — see utils/additionalCharges.js.
    additionalCharges: { type: Number, default: 0, min: 0 },
    additionalChargesLabel: { type: String, default: "Additional Charges" },

    discountAmount: { type: Number, default: 0, min: 0 },
    discountLabel: { type: String, default: "Discount Allowed" },
    // default 0, NOT 18 — changed 2026-09-10 per an explicit product rule:
    // GST is applied ONLY when the vendor actually specified a rate on their
    // package (step3_policiesAndCharges.gstRatePercent), never assumed. A
    // default of 18 meant every Booking/Enquiry whose `pricing` object was
    // built without an explicit taxRatePct (vendor-side manual bookings and
    // enquiries both did `... ?? undefined` -> Mongoose applied the default)
    // silently taxed the customer 18% on a package the vendor left GST-free.
    // The cart/checkout quote path was already correct (computeGst guards on
    // gstRatePercent != null); this closes the same gap on the persisted
    // Booking/Enquiry records the customer sees in their booking summary /
    // invoice.
    taxRatePct: { type: Number, default: 0, min: 0, max: 100 },
    taxLabel: { type: String, default: "GST" },
    updatedAt: { type: Date, default: null },
  },
  { _id: false }
);

/**
 * One instalment of the payment plan. Titles are the vendor's own — neither a
 * booking nor a proposal is limited to a fixed set of instalments.
 */
export const PaymentMilestoneSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    percentage: { type: Number, default: null, min: 0, max: 100 },
    amount: { type: Number, required: true },
    dueDate: { type: Date, default: null },
    status: { type: String, enum: MILESTONE_STATUSES, default: "Pending" },
    receivedDate: { type: Date, default: null },
    // Set on the milestone that collects one approved event-day extra charge
    // (Booking.extraCharges, services/extraChargeService.js). Such a
    // milestone belongs to the charge, not to the vendor's plan: replacing
    // the plan or repricing the booking leaves it alone.
    extraChargeId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: true }
);

/**
 * A customer- or vendor-supplied file. `name` and `sizeBytes` are carried so
 * the attachment can be listed without fetching it.
 */
export const AttachmentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    url: { type: String, default: null },
    contentType: { type: String, default: null },
    sizeBytes: { type: Number, default: null, min: 0 },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);
