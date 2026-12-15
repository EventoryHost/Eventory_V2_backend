import { z } from "zod";
import Booking, {
  PAYMENT_TYPES,
  MILESTONE_STATUSES,
  CHANGE_TYPES,
  ITEM_KINDS,
  CHANGE_REQUEST_STATUSES,
} from "../models/Booking.js";

/**
 * Body schema for the admin's full-control booking edit
 * (PUT /api/admin/bookings/:bookingId — see adminBookingController.js's
 * updateBooking for how each key is applied).
 *
 * Every key is optional and only the keys present are applied. Keys this
 * schema doesn't declare — bookingId, _id, createdAt/updatedAt,
 * packageSnapshot (schema-immutable), totalAmount (derived from pricing) —
 * are stripped by validateRequest, so none of those can be written even by
 * a client that sends a whole booking object back. Every key that IS sent
 * counts as an edit, though (a totalReceived is an override, a pricing
 * object re-prices), so the admin UI sends only the keys that changed.
 */

// Booking.js doesn't export its status list (only the PRE_ACCEPTANCE/
// TERMINAL groupings), so read it off the schema rather than retyping it —
// stays correct if the enum changes.
const BOOKING_STATUSES = Booking.schema.path("status").enumValues;

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
// "HH:MM" 24h. The hour's leading zero is optional because checkout-created
// bookings store the slot exactly as the package's slot value was typed
// (bookingCreationService.js matches \d{1,2}:\d{2}), so a "9:00" already on
// a booking must still round-trip through this form.
const TIME_HHMM = /^([01]?\d|2[0-3]):[0-5]\d$/;
// Date-only ("2026-10-12") or a full ISO timestamp.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ].*)?$/;

// A cleared text input arrives as "" — store null, which is what every
// nullable field on Booking uses for "not set".
const blankToNull = (schema) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? null : value),
    schema.nullable()
  );

const nullableString = (max) => blankToNull(z.string().trim().max(max));

const objectId = z.string().trim().regex(OBJECT_ID, "must be a valid id");

const time = z.string().trim().regex(TIME_HHMM, "must be a time in HH:MM (24h) format");
const nullableTime = blankToNull(time);

// Date.parse rolls an impossible day over instead of rejecting it
// ("2026-02-31" -> 3 March), so the calendar date itself is checked too.
const isCalendarDate = (value) => {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
};

const isoDate = z
  .string()
  .trim()
  .regex(ISO_DATE, "must be an ISO date string")
  .refine((value) => !Number.isNaN(Date.parse(value)) && isCalendarDate(value), "must be a valid date")
  .transform((value) => new Date(value));
const nullableDate = blankToNull(isoDate);

const amount = z.number().min(0);

const customerSchema = z.object({
  name: z.string().trim().min(1, "customer.name is required").max(200).optional(),
  phone: nullableString(30).optional(),
  email: nullableString(320).optional(),
});

const eventTimingSchema = z.object({
  startTime: nullableTime.optional(),
  endTime: nullableTime.optional(),
});

const guestRangeSchema = z
  .object({
    min: z.number().int().min(0).nullable().optional(),
    max: z.number().int().min(0).nullable().optional(),
  })
  .refine(
    (range) => range.min == null || range.max == null || range.min <= range.max,
    { message: "guestRange.min cannot be greater than guestRange.max", path: ["min"] }
  );

const pricingSchema = z.object({
  basePrice: amount.nullable().optional(),
  itemsAdded: amount.optional(),
  addonsAdded: amount.optional(),
  itemsRemoved: amount.optional(),
  addonsRemoved: amount.optional(),
  additionalCharges: amount.optional(),
  additionalChargesLabel: z.string().trim().max(100).optional(),
  discountAmount: amount.optional(),
  discountLabel: z.string().trim().max(100).optional(),
  taxRatePct: z.number().min(0).max(100).optional(),
  taxLabel: z.string().trim().max(50).optional(),
});

// Array entries mirror the subdocument schemas in Booking.js /
// negotiationSchemas.js field for field. `_id` is optional: supplied, it is
// kept (and matched against the stored entry); left out, Mongoose mints one.
const paymentMilestoneSchema = z.object({
  _id: objectId.optional(),
  title: z.string().trim().min(1).max(200),
  percentage: z.number().min(0).max(100).nullable().optional(),
  amount,
  dueDate: nullableDate.optional(),
  status: z.enum(MILESTONE_STATUSES).optional(),
  receivedDate: nullableDate.optional(),
});

const changeRequestSchema = z.object({
  _id: objectId.optional(),
  changeType: z.enum(CHANGE_TYPES),
  itemKind: z.enum(ITEM_KINDS).optional(),
  category: z.string().trim().min(1).max(200),
  item: z.string().trim().min(1).max(200),
  qty: z.number().min(1).optional(),
  status: z.enum(CHANGE_REQUEST_STATUSES).optional(),
  requestedAt: isoDate.optional(),
  respondedAt: nullableDate.optional(),
});

const customizeRequestSchema = z.object({
  _id: objectId.optional(),
  setupId: z.string().trim().min(1).max(200),
  itemId: z.string().trim().min(1).max(200),
  requestType: z.enum(["change", "add", "remove"]),
  label: z.string().trim().min(1).max(200),
  quantity: z.number().min(0).nullable().optional(),
  type: nullableString(100).optional(),
  colours: z.array(z.string().trim().max(50)).max(20).optional(),
  volume: nullableString(50).optional(),
  status: z.enum(CHANGE_REQUEST_STATUSES).optional(),
});

const selectedAddOnSchema = z.object({
  addOnId: nullableString(200).optional(),
  name: z.string().trim().min(1).max(200),
  price: amount.optional(),
  quantity: z.number().int().min(1).optional(),
  category: nullableString(100).optional(),
  subCategory: nullableString(100).optional(),
  color: nullableString(50).optional(),
  image: nullableString(2000).optional(),
});

// .url() accepts any scheme (see customerCartValidators.js's
// noteAttachmentsSchema on the data: URI it let through). A prefix check
// misses "DATA:" (schemes are case-insensitive) and "javascript:", so this
// allow-lists http(s) instead — the same rule as the admin UI's isHttpUrl.
const isHttpUrl = (value) => {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

const noteAttachmentsSchema = z
  .array(
    z
      .string()
      .trim()
      .url()
      .max(2000)
      .refine(isHttpUrl, "Attachments must be an uploaded http(s) file URL, not a base64 data URI")
  )
  .max(20);

// Two entries sharing an _id would both be stored, and every .id(x) lookup
// (Payment.milestoneId, the vendor's accept/decline) only finds the first.
const uniqueIds = (entries, ctx) => {
  const seen = new Set();
  entries.forEach((entry, index) => {
    if (!entry._id) return;
    const key = entry._id.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", message: "duplicate id", path: [index, "_id"] });
    }
    seen.add(key);
  });
};

export const adminUpdateBookingSchema = z.object({
  // Who / linked account
  customer: customerSchema.optional(),
  customerId: nullableString(100).optional(),

  // Event
  eventType: nullableString(100).optional(),
  eventDate: isoDate.optional(),
  startTime: nullableTime.optional(),
  endTime: nullableTime.optional(),
  eventTiming: eventTimingSchema.optional(),
  guestRange: guestRangeSchema.optional(),
  location: nullableString(500).optional(),
  mapLink: nullableString(2000).optional(),

  // Lifecycle — a free override: any status, from any status
  status: z.enum(BOOKING_STATUSES).optional(),
  respondByAt: nullableDate.optional(),
  confirmedAt: nullableDate.optional(),
  declinedAt: nullableDate.optional(),
  cancelledAt: nullableDate.optional(),
  declineReason: nullableString(1000).optional(),
  cancellationReason: nullableString(1000).optional(),
  cancelledBy: z.enum(["Vendor", "Customer"]).nullable().optional(),

  // Money
  paymentType: z.enum(PAYMENT_TYPES).optional(),
  convenienceFee: amount.nullable().optional(),
  convenienceFeeBreakdown: z.unknown().optional(),
  totalReceived: amount.optional(),
  pricing: pricingSchema.optional(),
  paymentMilestones: z.array(paymentMilestoneSchema).max(50).superRefine(uniqueIds).optional(),

  // Negotiation (full replace)
  changeRequests: z.array(changeRequestSchema).max(200).superRefine(uniqueIds).optional(),
  customizeRequests: z.array(customizeRequestSchema).max(200).superRefine(uniqueIds).optional(),
  selectedAddOns: z.array(selectedAddOnSchema).max(100).optional(),

  // Notes
  notes: nullableString(5000).optional(),
  eventNote: nullableString(5000).optional(),
  calendarNote: nullableString(5000).optional(),
  noteAttachments: noteAttachmentsSchema.optional(),

  // Assignment
  vendorId: z.string().trim().min(1).max(100).optional(),
  packageId: z.string().trim().min(1).max(100).optional(),
  assignedEmId: nullableString(100).optional(),
  assignedEmName: nullableString(200).optional(),
  vendorDeleted: z.boolean().optional(),

  // Not stored — saves through a vendor date conflict instead of a 409
  allowConflict: z.boolean().optional(),
});

// ─── Admin booking operations (adminBookingOpsController.js) ───

const requiredTime = time;
const reason = z.string().trim().max(1000);

// A customisation line the admin enters or decides. `price` is what the line
// adds (add / change) or takes off (remove) — stored on the request's note and
// summed into pricing.itemsAdded / itemsRemoved (requests carry no price).
const adminCustomizeLineSchema = z.object({
  setupId: z.string().trim().max(200).optional(),
  itemId: z.string().trim().max(200).optional(),
  requestType: z.enum(["change", "add", "remove"]),
  label: z.string().trim().min(1).max(200),
  quantity: z.number().min(0).nullable().optional(),
  type: nullableString(100).optional(),
  colours: z.array(z.string().trim().max(50)).max(20).optional(),
  volume: nullableString(50).optional(),
  status: z.enum(CHANGE_REQUEST_STATUSES).optional(),
  price: amount.optional(),
  note: nullableString(400).optional(),
});

// An add-on: one of the package's own (addOnId set) or a custom one.
const adminAddOnSchema = z.object({
  addOnId: nullableString(200).optional(),
  name: z.string().trim().min(1).max(200),
  price: amount,
  quantity: z.number().int().min(1).optional(),
  category: nullableString(100).optional(),
  subCategory: nullableString(100).optional(),
  color: nullableString(50).optional(),
  image: nullableString(2000).optional(),
  custom: z.boolean().optional(),
});

const selectedItemSchema = z.object({
  groupKey: z.string().trim().min(1).max(200),
  itemId: nullableString(200).optional(),
  itemName: z.string().trim().min(1).max(200),
  price: amount.optional(),
  isChargeable: z.boolean().optional(),
});

const adminPricingInputSchema = z.object({
  basePrice: amount.nullable().optional(),
  substituteItemsAdded: amount.optional(),
  additionalCharges: amount.optional(),
  additionalChargesLabel: z.string().trim().max(100).optional(),
  discountAmount: amount.optional(),
  discountLabel: z.string().trim().max(100).optional(),
  taxRatePct: z.number().min(0).max(100).optional(),
  taxLabel: z.string().trim().max(50).optional(),
});

const newMilestoneSchema = z.object({
  title: z.string().trim().min(1).max(200),
  percentage: z.number().min(0).max(100).nullable().optional(),
  amount,
  dueDate: nullableDate.optional(),
  status: z.enum(MILESTONE_STATUSES).optional(),
  receivedDate: nullableDate.optional(),
});

const bookingTargetFields = {
  vendorId: z.string().trim().min(1).max(100),
  packageId: objectId,
};

const eventFields = {
  eventType: nullableString(100).optional(),
  eventDate: isoDate,
  startTime: requiredTime,
  endTime: requiredTime,
  eventTiming: eventTimingSchema.optional(),
  guestRange: guestRangeSchema.optional(),
  location: nullableString(500).optional(),
  mapLink: nullableString(2000).optional(),
};

/** POST /api/admin/bookings — admin books a package for a customer. */
export const adminCreateBookingSchema = z.object({
  customer: z.object({
    name: z.string().trim().min(1, "customer.name is required").max(200),
    phone: z
      .string()
      .trim()
      .refine((v) => v.replace(/\D/g, "").length >= 10, "customer.phone must be a 10-digit mobile number"),
    email: nullableString(320).optional(),
  }),
  ...bookingTargetFields,
  ...eventFields,
  alternateCoordinator: z
    .object({ name: nullableString(200).optional(), phone: nullableString(30).optional() })
    .optional(),
  selectedItems: z.array(selectedItemSchema).max(100).optional(),
  customizeRequests: z.array(adminCustomizeLineSchema).max(100).optional(),
  addOns: z.array(adminAddOnSchema).max(100).optional(),
  pricing: adminPricingInputSchema.optional(),
  paymentType: z.enum(PAYMENT_TYPES),
  paymentMilestones: z.array(newMilestoneSchema).max(20).optional(),
  status: z.enum(["NewBooking", "Confirmed"]).optional(),
  notes: nullableString(5000).optional(),
  eventNote: nullableString(5000).optional(),
  calendarNote: nullableString(5000).optional(),
  allowConflict: z.boolean().optional(),
});

/** POST /api/admin/bookings/:id/respond — admin answers the requests, applied directly. */
export const adminRespondSchema = z.object({
  decisions: z
    .array(
      z.object({
        id: objectId,
        kind: z.enum(["customize", "change"]),
        status: z.enum(["Accepted", "Rejected"]),
        qty: z.number().min(1).optional(),
        price: amount.optional(),
        note: nullableString(400).optional(),
      })
    )
    .max(200)
    .optional(),
  newItems: z.array(adminCustomizeLineSchema).max(100).optional(),
  addOns: z
    .object({
      add: z.array(adminAddOnSchema).max(50).optional(),
      remove: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    })
    .optional(),
  pricing: adminPricingInputSchema.optional(),
  confirm: z.boolean().optional(),
  allowConflict: z.boolean().optional(),
});

/** PUT /api/admin/bookings/:id/details — date / venue / time change. */
export const adminChangeDetailsSchema = z.object({
  eventDate: isoDate.optional(),
  startTime: requiredTime.optional(),
  endTime: requiredTime.optional(),
  eventTiming: eventTimingSchema.optional(),
  location: nullableString(500).optional(),
  mapLink: nullableString(2000).optional(),
  guestRange: guestRangeSchema.optional(),
  reason: reason.min(1, "reason is required"),
  allowConflict: z.boolean().optional(),
});

export const adminDeclineSchema = z.object({ reason: reason.optional() });

export const adminCancelSchema = z.object({
  cancelledBy: z.enum(["Vendor", "Customer"]),
  reason: reason.min(1, "reason is required"),
  initiator: z.enum(["CUSTOMER", "VENDOR", "EVENTORY"]).optional(),
  actualOwner: z.enum(["CUSTOMER", "VENDOR", "EVENTORY", "SHARED", "EXTERNAL"]).optional(),
  affectedLineIds: z.array(z.string().trim().min(1)).optional(),
  verifiedIrreversibleCost: z.number().min(0).optional(),
  approvedReservationLoss: z.number().min(0).optional(),
  executedValue: z.number().min(0).optional(),
  sharedCustomerResponsibilityPct: z.number().min(0).max(100).optional(),
  approvedEmergencyCustomerPct: z.number().min(0).max(100).optional(),
  useV2Policy: z.boolean().optional(),
});

export const adminVerifyCommitmentSchema = z.object({
  verificationStatus: z.enum(["PENDING", "VERIFIED", "PARTIALLY_VERIFIED", "REJECTED"]),
  verifiedAmount: z.number().min(0).nullable().optional(),
  verificationNote: nullableString(500).optional(),
  verifiedBy: z.string().trim().max(100).optional(),
});

export const adminLmcSchema = z.object({
  summary: z.string().trim().min(1).max(500),
  requestedBy: z.enum(["CUSTOMER", "VENDOR", "ADMIN"]).optional(),
  lmcAffectedValue: z.number().min(0).max(100000000).default(0),
  emOverrideClass: z.enum(["NONE", "SIMPLE", "COORDINATED", "COMPLEX", "CRITICAL"]).optional(),
  emOverrideReason: nullableString(500).optional(),
  isInFreeChangeWindow: z.boolean().optional(),
  primitives: z.record(z.string(), z.any()).optional(),
  affectedLines: z.array(z.record(z.string(), z.any())).optional(),
});

export const adminFulfilmentMilestoneSchema = z.object({
  key: z.string().trim().min(1).max(80),
  actorRole: z.enum(["VENDOR", "CUSTOMER", "ADMIN", "SYSTEM"]).optional(),
  proofUrl: z.string().trim().url().max(2000).nullable().optional(),
  notes: nullableString(500).optional(),
  at: nullableDate.optional(),
});

export const adminRecoveryOverlaySchema = z.object({
  recoveryStatus: z.enum(["NONE", "AT_RISK", "RECOVERY_IN_PROGRESS", "RESOLVED"]),
  recoveryReason: nullableString(500).optional(),
});

export const adminFailureAssessSchema = z.object({
  explicitSeverity: z.enum(["S1", "S2", "S3", "S4"]).optional(),
  isNoShowOrAbandoned: z.boolean().optional(),
  safetyOrFraudBreach: z.boolean().optional(),
  replacementRequired: z.boolean().optional(),
  recoveryFeasible: z.boolean().optional(),
  arrived: z.boolean().optional(),
  serviceReadyByBreachMinutes: z.number().min(0).optional(),
  impactedScopePct: z.number().min(0).max(1).optional(),
  unrecoveredDeliverableCount: z.number().int().min(0).optional(),
  customerImpact: z.enum(["LOW", "MODERATE", "HIGH", "SEVERE"]).optional(),
  approvedEmergencyWaiver: z.number().min(0).optional(),
  emergencyWaiverExceptionApproved: z.boolean().optional(),
  replacementCost: z.number().min(0).optional(),
  replacementBookingId: z.string().trim().max(100).nullable().optional(),
  applicableVendorFailureRecovery: z.number().min(0).optional(),
  assessedBy: z.string().trim().max(100).optional(),
});

export const adminReassignSchema = z.object({
  newVendorId: z.string().trim().min(1).max(100),
  newPackageId: objectId,
  reason: reason.min(1, "reason is required"),
  keepDecisions: z.boolean().optional(),
  allowConflict: z.boolean().optional(),
});

export const adminCompleteSchema = z.object({ force: z.boolean().optional() });

export const adminEventDayStepSchema = z.object({
  photos: z.array(z.string().trim().url().max(2000)).max(10).optional(),
  // When it actually happened, if the admin is back-filling.
  at: nullableDate.optional(),
});

export const adminGroundContactSchema = z.object({
  name: z.string().trim().min(1).max(60),
  phone: z.string().trim().min(10).max(20),
});

export const adminDayRequestSchema = z.object({ text: z.string().trim().min(1).max(500) });

export const adminDayRequestUpdateSchema = z
  .object({
    message: nullableString(1000).optional(),
    photos: z.array(z.string().trim().url().max(2000)).max(10).optional(),
  })
  .refine((v) => Boolean(v.message) || (v.photos?.length ?? 0) > 0, {
    message: "Send a message or at least one photo",
  });

export const adminIssueUpdateSchema = z.object({ status: z.enum(["Open", "Resolved"]) });

// ─── Vendor payouts recorded by the team (adminPayoutController.js) ───
// Payouts are made offline; these are the payment details stored on the
// Transaction (amount, transferMode, transferId = UTR / reference, receivedDate).
export const PAYOUT_MODES = ["neft", "imps", "rtgs", "upi", "cash", "cheque", "other"];

const payoutPaymentFields = {
  amount: z.number().positive("amount must be more than 0"),
  transferMode: z.enum(PAYOUT_MODES),
  transferId: z.string().trim().min(1, "Enter the UTR / payment reference").max(100),
  paidAt: isoDate.optional(),
  force: z.boolean().optional(),
};

/** POST /api/admin/payouts/:transactionId/record — settle a due record. */
export const adminRecordPayoutSchema = z.object(payoutPaymentFields);

/** POST /api/admin/payouts — a payout for a booking with no due record. */
export const adminCreatePayoutSchema = z.object({
  bookingId: z.string().trim().min(1).max(100),
  milestoneTitle: z.string().trim().max(200).optional(),
  ...payoutPaymentFields,
});

export default { adminUpdateBookingSchema };
