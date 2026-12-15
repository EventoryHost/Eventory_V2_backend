import mongoose from "mongoose";
import { PackagePolicyProfileSchema } from "./policyV2Schemas.js";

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
    policyProfile: { type: PackagePolicyProfileSchema, immutable: true, default: null },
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

// PDP "Customize items" workshop requests — added 2026-08-27 per the
// frontend team's exact request (their suggested shape, used verbatim).
// DELIBERATELY SEPARATE from ChangeRequestSchema/changeRequests above,
// which already covers a similar-in-spirit "customer requests an item
// change, vendor decides" concept but a different shape (changeType Add/
// Remove only, no "change" type; category/item free text, no setupId;
// no colour/type/volume). Confirmed with the user before adding this
// rather than trying to force the frontend's shape into changeRequests or
// guessing how the two should reconcile — flagged here as a likely future
// duplication worth resolving with whoever owns changeRequests, not
// silently merged. See CartItem.js's CustomizeRequestSchema for the
// customer-side origin of this same shape (Cart -> CheckoutSession line ->
// here, unchanged at each hop). Accept-and-store only, same as upstream —
// no validation against the package's actual item catalog.
export const CustomizeRequestSchema = new mongoose.Schema(
  {
    setupId: { type: String, required: true },
    itemId: { type: String, required: true },
    requestType: { type: String, enum: ["change", "add", "remove"], required: true },
    label: { type: String, required: true, trim: true },
    quantity: { type: Number, default: null, min: 0 },
    type: { type: String, default: null, trim: true },
    colours: { type: [String], default: [] },
    volume: { type: String, default: null, trim: true },
    // Added 2026-09-22 with `_id: true` below, so the vendor can decide each
    // request individually from the booking details screen. Reuses
    // CHANGE_REQUEST_STATUSES rather than minting a parallel enum — the
    // decision a vendor makes here is the same` Pending/Accepted/Rejected
    // decision changeRequests already carries, even though the two request
    // shapes stay separate (see this schema's own comment above).
    status: {
      type: String,
      enum: CHANGE_REQUEST_STATUSES,
      default: "Pending",
    },
    // When the vendor last decided this request — stamped by updateBooking,
    // same as ChangeRequestSchema's own respondedAt.
    respondedAt: { type: Date, default: null },
    // When the customer sent it. Requests carried from checkout predate the
    // field; ones sent later from "Still needs changes" on Review Proposal
    // carry it, so the vendor can tell a follow-up round apart.
    requestedAt: { type: Date, default: null },
    // The vendor's optional reason when rejecting — see ChangeRequestSchema.
    vendorNote: { type: String, default: null, trim: true, maxlength: 500 },
  },
  // `_id: true` — was false until 2026-09-22. The vendor's accept/decline
  // addresses one request by id, so ids must be STABLE: Mongoose mints a
  // fresh _id every time it hydrates a subdocument that has none stored, so
  // an id read in a GET would not match the one a later PUT resolves
  // against. scripts/backfill-customize-request-ids.mjs persists ids on
  // every already-stored booking; run it before relying on this.
  { _id: true }
);

// An add-on the vendor offers on top of the package while answering the
// customer's requests. The top-level fields are what list screens read;
// `details` keeps the full add-on exactly as the vendor's package add-on
// form produced it (vendor-type specific: physicalSpec, materialOptions,
// spaceDetails, ...).
export const CustomAddOnSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    addOnType: { type: String, default: null, trim: true },
    category: { type: String, default: null, trim: true },
    subCategory: { type: String, default: null, trim: true },
    price: { type: Number, default: 0, min: 0 },
    billingUnit: { type: String, default: null, trim: true },
    quantity: { type: Number, default: 1, min: 1 },
    image: { type: String, default: null },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
    addedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);
