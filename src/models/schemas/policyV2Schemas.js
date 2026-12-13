import mongoose from "mongoose";

/**
 * Shared Mongoose sub-schemas for Eventory V2 Cancellation, LMC,
 * Commitment State (C0-C5), Fulfilment Milestones, and Failure / Replacement.
 */

export const PackagePolicyProfileSchema = new mongoose.Schema(
  {
    fmsClass: { type: String, enum: ["F", "M", "S"], default: null },
    serviceProfileKey: { type: String, default: null },
    freeChangeWindowDays: { type: Number, default: null },
    itemFmsOverrides: [
      {
        itemKey: { type: String, required: true },
        label: { type: String, default: null },
        fmsClass: { type: String, enum: ["F", "M", "S"], required: true },
      },
    ],
  },
  { _id: false }
);

export const BookingLinePolicySchema = new mongoose.Schema(
  {
    lineId: { type: String, required: true },
    label: { type: String, required: true },
    kind: { type: String, enum: ["BASE", "ADDON", "CUSTOM_ADDON", "CUSTOM_ITEM", "OTHER"], default: "BASE" },
    value: { type: Number, required: true, min: 0 },
    fmsClass: { type: String, enum: ["F", "M", "S"], default: "M" },
    serviceProfileKey: { type: String, default: null },
    commitmentState: { type: String, enum: ["C0", "C1", "C2", "C3", "C4", "C5"], default: "C0" },
    active: { type: Boolean, default: true },
  },
  { _id: false }
);

export const BookingRevisionSchema = new mongoose.Schema(
  {
    revisionNumber: { type: Number, required: true },
    source: { type: String, enum: ["INITIAL_BOOKING", "LMC_ACCEPTED", "PROPOSAL_ACCEPTED", "ADMIN_REVISION", "PARTIAL_CANCEL"], default: "INITIAL_BOOKING" },
    lmcRequestId: { type: String, default: null },
    lines: { type: [BookingLinePolicySchema], default: [] },
    vendorServiceTotal: { type: Number, default: 0 },
    baseServiceFeeSnapshot: { type: Number, default: 0 },
    acceptedLmcModifierCumulative: { type: Number, default: 0 },
    totalAmountSnapshot: { type: Number, default: 0 },
    acceptedAt: { type: Date, default: Date.now },
    acceptedBy: { type: String, default: "CUSTOMER" },
  },
  { _id: false }
);

export const CommitmentEventSchema = new mongoose.Schema(
  {
    commitmentEventId: { type: String, required: true },
    bookingLineId: { type: String, default: "base" },
    fromState: { type: String, enum: ["C0", "C1", "C2", "C3", "C4", "C5"], default: "C0" },
    toState: { type: String, enum: ["C0", "C1", "C2", "C3", "C4", "C5"], required: true },
    eventType: { type: String, required: true },
    amount: { type: Number, default: 0, min: 0 },
    verifiedAmount: { type: Number, default: null, min: 0 },
    costCategory: {
      type: String,
      enum: ["NONE", "IRREVERSIBLE_COST", "RESERVATION_LOSS", "EXECUTED_VALUE"],
      default: "NONE",
    },
    evidence: { type: [String], default: [] },
    notes: { type: String, default: null },
    actorRole: { type: String, enum: ["VENDOR", "ADMIN", "SYSTEM"], default: "VENDOR" },
    actorId: { type: String, default: null },
    verificationStatus: {
      type: String,
      enum: ["PENDING", "VERIFIED", "PARTIALLY_VERIFIED", "REJECTED"],
      default: "PENDING",
    },
    verifiedBy: { type: String, default: null },
    verifiedAt: { type: Date, default: null },
    verificationNote: { type: String, default: null },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

export const FulfilmentMilestoneEntrySchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    phase: { type: String, enum: ["BEFORE_EVENT", "EVENT_DAY"], required: true },
    label: { type: String, required: true },
    completedAt: { type: Date, default: Date.now },
    actorRole: { type: String, enum: ["VENDOR", "CUSTOMER", "ADMIN", "SYSTEM"], default: "VENDOR" },
    proofUrl: { type: String, default: null },
    notes: { type: String, default: null },
  },
  { _id: false }
);

export const FulfilmentStateSchema = new mongoose.Schema(
  {
    stage: { type: String, default: null },
    milestones: { type: [FulfilmentMilestoneEntrySchema], default: [] },
    recoveryStatus: {
      type: String,
      enum: ["NONE", "AT_RISK", "RECOVERY_IN_PROGRESS", "RESOLVED"],
      default: "NONE",
    },
    recoveryReason: { type: String, default: null },
    recoveryUpdatedAt: { type: Date, default: null },
    serviceReadyByAt: { type: Date, default: null },
  },
  { _id: false }
);

export const LMCRequestSchema = new mongoose.Schema(
  {
    lmcId: { type: String, required: true },
    requestedBy: { type: String, enum: ["CUSTOMER", "VENDOR", "ADMIN"], default: "CUSTOMER" },
    summary: { type: String, required: true },
    affectedLines: { type: [mongoose.Schema.Types.Mixed], default: [] },
    primitives: { type: mongoose.Schema.Types.Mixed, default: {} },
    urgencyTier: { type: String, enum: ["U0", "U1", "U2", "U3"], required: true },
    dependencyTier: { type: String, enum: ["D0", "D1", "D2", "D3"], required: true },
    derivedClass: { type: String, enum: ["NONE", "SIMPLE", "COORDINATED", "COMPLEX", "CRITICAL"], required: true },
    effectiveClass: { type: String, enum: ["NONE", "SIMPLE", "COORDINATED", "COMPLEX", "CRITICAL"], required: true },
    emOverrideReason: { type: String, default: null },
    lmcAffectedValue: { type: Number, default: 0 },
    waivedByFreeWindow: { type: Boolean, default: false },
    internalLmcModifier: { type: Number, default: 0 },
    consolidatedServiceFee: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ["PENDING_REVIEW", "QUOTED_TO_CUSTOMER", "ACCEPTED", "REJECTED", "CANCELLED"],
      default: "PENDING_REVIEW",
    },
    customerAcceptedAt: { type: Date, default: null },
    resultingRevisionNumber: { type: Number, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);
