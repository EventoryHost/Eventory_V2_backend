import { generateISTId } from "../../utils/idGenerator.js";
import { round2 } from "../../utils/money.js";
import Transaction from "../../models/Transaction.js";
import { getActiveRules } from "../commercial/ruleSetService.js";
import { evaluateCancellation } from "./cancellationEngine.js";
import { evaluateLmc } from "./lmcEngine.js";
import { summarizeCommitmentEvents, deriveNextCommitmentState } from "./commitmentService.js";
import { recordFulfilmentMilestone } from "./fulfilmentMilestoneService.js";
import { evaluateFailureAndReplacement } from "./vendorFailureEngine.js";
import { POLICY_RULES_V1 } from "./policyRules.v1.js";

/**
 * Orchestrates V2 policy state mutations on Booking & Transaction models,
 * keeping controllers thin and calculations 100% consistent with the
 * Admin V2 Policy Simulator.
 */

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export function resolveBookingPolicyProfile(booking, rules) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const vendorType = booking?.packageSnapshot?.vendorType || null;
  const snapshotProfile = booking?.packageSnapshot?.policyProfile || {};
  const serviceProfileKey =
    snapshotProfile.serviceProfileKey ||
    (vendorType && v2.defaultProfileByVendorType?.[vendorType]) ||
    "decorator_standard";
  const profileDef = v2.serviceProfiles?.[serviceProfileKey] || {};
  const fmsClass = snapshotProfile.fmsClass || profileDef.defaultFms || "M";
  return {
    vendorType,
    serviceProfileKey,
    fmsClass,
    freeChangeWindowDays: snapshotProfile.freeChangeWindowDays ?? null,
    itemFmsOverrides: snapshotProfile.itemFmsOverrides || [],
  };
}

export function buildRevisionLinesFromBooking(booking, rules) {
  const { fmsClass, serviceProfileKey, itemFmsOverrides } = resolveBookingPolicyProfile(booking, rules);
  const overrideMap = new Map(
    itemFmsOverrides.map((o) => [String(o.itemKey || o.label || "").toLowerCase(), o.fmsClass])
  );
  const pickFms = (key, label) =>
    overrideMap.get(String(key || "").toLowerCase()) ||
    overrideMap.get(String(label || "").toLowerCase()) ||
    fmsClass;

  const lines = [];
  const basePrice = Math.max(0, num(booking?.pricing?.basePrice ?? booking?.packageSnapshot?.price, 0));
  lines.push({
    lineId: "base",
    label: booking?.packageSnapshot?.name || "Base Package",
    kind: "BASE",
    value: basePrice,
    fmsClass: pickFms("base", booking?.packageSnapshot?.name),
    serviceProfileKey,
    commitmentState: booking?.commitmentState?.currentState || "C0",
    active: true,
  });

  (booking?.selectedItems || []).forEach((item, idx) => {
    if (!item?.isChargeable || !(num(item.price, 0) > 0)) return;
    lines.push({
      lineId: `item_${idx + 1}`,
      label: item.itemName || `Selected Item ${idx + 1}`,
      kind: "CUSTOM_ITEM",
      value: num(item.price, 0),
      fmsClass: pickFms(`item_${idx + 1}`, item.itemName),
      serviceProfileKey,
      commitmentState: booking?.commitmentState?.currentState || "C0",
      active: true,
    });
  });

  (booking?.selectedAddOns || []).forEach((addon, idx) => {
    const val = round2(num(addon?.price, 0) * Math.max(1, num(addon?.quantity, 1)));
    if (!(val > 0)) return;
    lines.push({
      lineId: `addon_${idx + 1}`,
      label: addon.name || `Add-On ${idx + 1}`,
      kind: "ADDON",
      value: val,
      fmsClass: pickFms(addon.addOnId || `addon_${idx + 1}`, addon.name),
      serviceProfileKey,
      commitmentState: booking?.commitmentState?.currentState || "C0",
      active: true,
    });
  });

  (booking?.customAddOns || []).forEach((addon, idx) => {
    const val = round2(num(addon?.price, 0) * Math.max(1, num(addon?.quantity, 1)));
    if (!(val > 0)) return;
    lines.push({
      lineId: `custom_addon_${idx + 1}`,
      label: addon.name || `Custom Add-On ${idx + 1}`,
      kind: "CUSTOM_ADDON",
      value: val,
      fmsClass: pickFms(`custom_addon_${idx + 1}`, addon.name),
      serviceProfileKey,
      commitmentState: booking?.commitmentState?.currentState || "C0",
      active: true,
    });
  });

  return lines;
}

export function initializeBookingPolicyState(booking, rules, { accepted = false } = {}) {
  const lines = buildRevisionLinesFromBooking(booking, rules);
  const vendorServiceTotal = round2(lines.reduce((s, l) => s + l.value, 0));
  const initialCommit = accepted ? "C1" : "C0";
  const stampedLines = lines.map((l) => ({ ...l, commitmentState: initialCommit }));

  booking.currentRevisionNumber = 1;
  booking.acceptedRevisions = [
    {
      revisionNumber: 1,
      source: "INITIAL_BOOKING",
      lines: stampedLines,
      vendorServiceTotal,
      baseServiceFeeSnapshot: num(booking.convenienceFee, 0),
      acceptedLmcModifierCumulative: 0,
      totalAmountSnapshot: num(booking.totalAmount, vendorServiceTotal),
      acceptedAt: new Date(),
      acceptedBy: "CUSTOMER",
    },
  ];
  booking.commitmentState = {
    currentState: initialCommit,
    lineStates: stampedLines,
  };
  booking.fulfilment = {
    stage: accepted ? "BOOKING_CONFIRMED" : null,
    milestones: accepted
      ? [
          {
            key: "BOOKING_CONFIRMED",
            phase: "BEFORE_EVENT",
            label: "Booking Confirmed",
            completedAt: new Date(),
            actorRole: "VENDOR",
            notes: "Initial booking acceptance",
          },
        ]
      : [],
    recoveryStatus: "NONE",
    recoveryReason: null,
    recoveryUpdatedAt: null,
    serviceReadyByAt: booking?.fulfilment?.serviceReadyByAt || booking?.eventDate || null,
  };
}

export function getLatestAcceptedRevision(booking, rules) {
  const revs = booking?.acceptedRevisions;
  if (Array.isArray(revs) && revs.length > 0) {
    return revs[revs.length - 1];
  }
  const lines = buildRevisionLinesFromBooking(booking, rules);
  return {
    revisionNumber: booking?.currentRevisionNumber || 1,
    lines,
    vendorServiceTotal: round2(lines.reduce((s, l) => s + l.value, 0)),
    baseServiceFeeSnapshot: num(booking?.convenienceFee, 0),
    acceptedLmcModifierCumulative: 0,
    totalAmountSnapshot: num(booking?.totalAmount, 0),
  };
}

export async function getVendorAdvancePaid(bookingId) {
  if (!bookingId) return 0;
  const txns = await Transaction.find({
    bookingId: String(bookingId),
    entryType: { $in: ["MILESTONE_PAYOUT", null] },
    status: { $in: ["Received", "Pending"] },
  })
    .select("amount status")
    .lean();
  return round2(txns.reduce((sum, t) => sum + num(t.amount, 0), 0));
}

export async function previewBookingCancellation(booking, options = {}) {
  const rules = options.rules || (await getActiveRules());
  const rev = getLatestAcceptedRevision(booking, rules);
  const profile = resolveBookingPolicyProfile(booking, rules);
  const activeLines = (rev.lines || []).filter((l) => l.active !== false);

  const affectedLineIds = Array.isArray(options.affectedLineIds) && options.affectedLineIds.length
    ? options.affectedLineIds.map(String)
    : null;
  const affectedLines = affectedLineIds
    ? activeLines.filter((l) => affectedLineIds.includes(String(l.lineId)))
    : activeLines;

  const commitSummary = summarizeCommitmentEvents(booking.commitmentEvents || [], affectedLineIds);
  const baseFeeSnapshot = num(rev.baseServiceFeeSnapshot ?? booking.convenienceFee, 0);
  const acceptedLmcModifier = num(rev.acceptedLmcModifierCumulative, 0);
  const totalFeeAndLmc = round2(baseFeeSnapshot + acceptedLmcModifier);
  const totalReceived = num(booking.totalReceived, 0);
  // Service fee portion vs service payment allocation from totalReceived
  const feePaidTotal = options.feePaidOverride != null ? num(options.feePaidOverride, 0) : Math.min(totalReceived, totalFeeAndLmc);
  const baseFeePaid = totalFeeAndLmc > 0 ? round2(feePaidTotal * (baseFeeSnapshot / totalFeeAndLmc)) : 0;
  const lmcModifierPaid = round2(Math.max(0, feePaidTotal - baseFeePaid));
  const paidServiceComponent =
    options.paidServiceOverride != null ? num(options.paidServiceOverride, 0) : round2(Math.max(0, totalReceived - feePaidTotal));

  const vendorAdvancePaid =
    options.vendorAdvancePaidOverride != null
      ? num(options.vendorAdvancePaidOverride, 0)
      : await getVendorAdvancePaid(booking._id);

  const executionStarted =
    Boolean(options.executionStarted) ||
    ["C4", "C5"].includes(booking?.commitmentState?.currentState) ||
    Boolean(booking?.checkedInAt && booking?.setupCompletedAt);

  const result = evaluateCancellation(
    {
      initiator: options.initiator || "CUSTOMER",
      actualOwner: options.actualOwner || options.initiator || "CUSTOMER",
      vendorConfirmed: options.vendorConfirmed ?? !["NewBooking", "Viewed", "InDiscussion"].includes(booking.status),
      bookingTotalServiceValue: rev.vendorServiceTotal || booking.totalAmount || 0,
      isPartial: Boolean(affectedLineIds && affectedLineIds.length < activeLines.length),
      affectedLines: affectedLines.map((l) => ({
        lineId: l.lineId,
        label: l.label,
        value: l.value,
        fmsClass: l.fmsClass || profile.fmsClass,
        serviceProfileKey: l.serviceProfileKey || profile.serviceProfileKey,
        vendorType: profile.vendorType,
        commitmentState: l.commitmentState || booking?.commitmentState?.currentState || "C0",
        executionStarted,
      })),
      eventAt: booking.eventDate,
      asOf: options.asOf || new Date(),
      verifiedIrreversibleCost: options.verifiedIrreversibleCost ?? commitSummary.verifiedIrreversibleCost,
      approvedReservationLoss: options.approvedReservationLoss ?? commitSummary.approvedReservationLoss,
      executedValue: options.executedValue ?? commitSummary.executedValue,
      paidServiceComponent,
      baseFeeSnapshot,
      baseFeePaid,
      acceptedLmcModifier,
      lmcModifierPaid,
      vendorAdvancePaid,
      otherApprovedRefunds: num(options.otherApprovedRefunds, 0),
      sharedCustomerResponsibilityPct: options.sharedCustomerResponsibilityPct,
      approvedEmergencyCustomerPct: options.approvedEmergencyCustomerPct,
      allowVendorCostRecoveryOnFault: options.allowVendorCostRecoveryOnFault,
      approvedVendorEarnedOnFault: options.approvedVendorEarnedOnFault,
    },
    rules
  );

  return { rules, revisionNumber: rev.revisionNumber, commitmentSummary: commitSummary, result };
}

/** Persist separate cancellation settlement & vendor advance recovery/entitlement Transaction rows cleanly. */
export async function recordCancellationLedgers(booking, evaluation, actorId = null) {
  const bookingIdStr = String(booking._id);
  const caseRef = generateISTId("CXL");
  const { vendorSettlement, attribution } = evaluation;

  booking.cancellationRecord = {
    caseReferenceId: caseRef,
    assessedAt: new Date(),
    assessedBy: actorId,
    ...evaluation,
  };

  // Update booking.refund using Customer Settlement results (non-destructive if already higher)
  const paid = evaluation.customerSettlement.paidServiceComponent + evaluation.serviceFee.feeRetained + evaluation.serviceFee.feeRefund;
  booking.refund = {
    paid: num(booking.totalReceived, paid),
    amount: evaluation.customerSettlement.totalRefund,
    charges: evaluation.charges.finalCancellationCharge + evaluation.serviceFee.feeRetained,
    policy: evaluation.scope?.lines?.[0]?.fmsClass || "M",
    status: attribution.manualReviewRequired ? "team_review" : evaluation.customerSettlement.totalRefund > 0 ? "pending" : "none",
    reason: attribution.notes?.join(" ") || null,
    calculatedAt: new Date(),
  };

  // Write separate Vendor Advance Recovery OR Balance Payable ledger entry idempotently
  if (vendorSettlement.unearnedAdvanceRecovery > 0) {
    const exists = await Transaction.exists({ bookingId: bookingIdStr, entryType: "ADVANCE_RECOVERY" });
    if (!exists) {
      await Transaction.create({
        vendorId: booking.vendorId,
        bookingId: bookingIdStr,
        customerName: booking.customer?.name || null,
        eventDate: booking.eventDate || null,
        milestoneTitle: `Unearned Advance Recovery (${caseRef})`,
        amount: vendorSettlement.unearnedAdvanceRecovery,
        status: "PaymentDue",
        entryType: "ADVANCE_RECOVERY",
        direction: "DEBIT",
        caseReferenceId: caseRef,
      });
    }
  } else if (vendorSettlement.vendorBalancePayable > 0) {
    const exists = await Transaction.exists({ bookingId: bookingIdStr, entryType: "CANCELLATION_ENTITLEMENT" });
    if (!exists) {
      await Transaction.create({
        vendorId: booking.vendorId,
        bookingId: bookingIdStr,
        customerName: booking.customer?.name || null,
        eventDate: booking.eventDate || null,
        milestoneTitle: `Vendor Cancellation Entitlement (${caseRef})`,
        amount: vendorSettlement.vendorBalancePayable,
        grossAmount: vendorSettlement.vendorEntitlement,
        commission: 0, // Normal commission NEVER deducted on cancellation entitlement
        status: "PaymentDue",
        entryType: "CANCELLATION_ENTITLEMENT",
        direction: "CREDIT",
        caseReferenceId: caseRef,
      });
    }
  }

  return booking.cancellationRecord;
}

export async function recordFailureAndReplacementLedgers(booking, inputs = {}, { replacementCost = 0, replacementBookingId = null, actorId = null } = {}) {
  const rules = await getActiveRules();
  const rev = getLatestAcceptedRevision(booking, rules);
  const vendorAdvanceReleased =
    inputs.vendorAdvanceReleased != null ? num(inputs.vendorAdvanceReleased, 0) : await getVendorAdvancePaid(booking._id);
  const commitSummary = summarizeCommitmentEvents(booking.commitmentEvents || []);
  const recognisedVendorCost =
    inputs.recognisedVendorCost != null ? num(inputs.recognisedVendorCost, 0) : commitSummary.rawCommitmentFloor;

  const evalResult = evaluateFailureAndReplacement(
    {
      ...inputs,
      affectedServiceValue: inputs.affectedServiceValue ?? rev.vendorServiceTotal ?? booking.totalAmount,
      originalServiceBudget: inputs.originalServiceBudget ?? rev.vendorServiceTotal ?? booking.totalAmount,
      packageBand: inputs.packageBand ?? booking?.commercialSnapshot?.packageBand,
      vendorAdvanceReleased,
      recognisedVendorCost,
      replacementCost,
      hoursToEvent:
        inputs.hoursToEvent ??
        (booking.eventDate ? (new Date(booking.eventDate).getTime() - Date.now()) / (60 * 60 * 1000) : undefined),
    },
    rules
  );

  const failRef = generateISTId("FAIL");
  booking.failureCase = {
    caseReferenceId: failRef,
    assessedAt: new Date(),
    assessedBy: actorId,
    ...evalResult.severityAssessment,
    ...evalResult.failureLiability,
    advanceRecovery: evalResult.advanceRecovery,
  };

  if (replacementCost > 0 || replacementBookingId) {
    booking.replacementCase = {
      replacementBookingId: replacementBookingId ? String(replacementBookingId) : null,
      assessedAt: new Date(),
      ...evalResult.replacementProtection,
    };
  }

  const bookingIdStr = String(booking._id);

  // Separate ADVANCE_RECOVERY entry
  if (evalResult.advanceRecovery.unearnedAdvanceRecovery > 0) {
    const existsAdv = await Transaction.exists({ bookingId: bookingIdStr, entryType: "ADVANCE_RECOVERY" });
    if (!existsAdv) {
      await Transaction.create({
        vendorId: booking.vendorId,
        bookingId: bookingIdStr,
        customerName: booking.customer?.name || null,
        eventDate: booking.eventDate || null,
        milestoneTitle: `Unearned Advance Recovery (${failRef})`,
        amount: evalResult.advanceRecovery.unearnedAdvanceRecovery,
        status: "PaymentDue",
        entryType: "ADVANCE_RECOVERY",
        direction: "DEBIT",
        caseReferenceId: failRef,
      });
    }
  }

  // Strictly separate S1-S4 FAILURE_LIABILITY entry
  if (evalResult.failureLiability.finalFailureLiability > 0) {
    const existsFail = await Transaction.exists({ bookingId: bookingIdStr, entryType: "FAILURE_LIABILITY" });
    if (!existsFail) {
      await Transaction.create({
        vendorId: booking.vendorId,
        bookingId: bookingIdStr,
        customerName: booking.customer?.name || null,
        eventDate: booking.eventDate || null,
        milestoneTitle: `Vendor Failure Liability ${evalResult.severityAssessment.severity} (${failRef})`,
        amount: evalResult.failureLiability.finalFailureLiability,
        status: "PaymentDue",
        entryType: "FAILURE_LIABILITY",
        direction: "DEBIT",
        caseReferenceId: failRef,
      });
    }
  }

  return evalResult;
}

export function applyCommitmentEventToBooking(booking, { eventType, bookingLineId = "base", amount = 0, costCategory = "NONE", evidence = [], notes = null, actorRole = "VENDOR", actorId = null }) {
  const fromState = booking?.commitmentState?.currentState || "C0";
  const toState = deriveNextCommitmentState(fromState, eventType);
  const event = {
    commitmentEventId: generateISTId("CEV"),
    bookingLineId,
    fromState,
    toState,
    eventType,
    amount: Math.max(0, num(amount, 0)),
    verifiedAmount: null,
    costCategory,
    evidence: Array.isArray(evidence) ? evidence : [],
    notes,
    actorRole,
    actorId,
    verificationStatus: costCategory === "NONE" ? "VERIFIED" : "PENDING",
    timestamp: new Date(),
  };

  booking.commitmentEvents = [...(booking.commitmentEvents || []), event];
  booking.commitmentState = {
    currentState: toState,
    lineStates: (booking.commitmentState?.lineStates || []).map((l) =>
      !bookingLineId || l.lineId === bookingLineId ? { ...l, commitmentState: toState } : l
    ),
  };
  return event;
}

export async function applyFulfilmentMilestoneToBooking(booking, params) {
  const rules = params.rules || (await getActiveRules());
  const next = recordFulfilmentMilestone({
    current: booking.fulfilment || {},
    key: params.key,
    actorRole: params.actorRole || "VENDOR",
    proofUrl: params.proofUrl || null,
    notes: params.notes || null,
    at: params.at || new Date(),
    rules,
  });

  booking.fulfilment = {
    stage: next.stage,
    milestones: next.milestones,
    recoveryStatus: booking.fulfilment?.recoveryStatus || "NONE",
    recoveryReason: booking.fulfilment?.recoveryReason || null,
    recoveryUpdatedAt: booking.fulfilment?.recoveryUpdatedAt || null,
    serviceReadyByAt: booking.fulfilment?.serviceReadyByAt || booking.eventDate || null,
  };

  Object.assign(booking, next.legacyPatch);
  if (next.triggeredCommitmentState) {
    booking.commitmentState = {
      currentState: next.triggeredCommitmentState,
      lineStates: (booking.commitmentState?.lineStates || []).map((l) => ({
        ...l,
        commitmentState: next.triggeredCommitmentState,
      })),
    };
  }
  return booking.fulfilment;
}

export async function createLmcRequestOnBooking(booking, payload = {}, actorRole = "CUSTOMER") {
  const rules = await getActiveRules();
  const rev = getLatestAcceptedRevision(booking, rules);
  const profile = resolveBookingPolicyProfile(booking, rules);

  const lmcEval = evaluateLmc(
    {
      ...payload.primitives,
      daysRemaining: payload.daysRemaining,
      hoursRemaining: payload.hoursRemaining,
      eventAt: booking.eventDate,
      requestedBy: payload.requestedBy || actorRole,
      serviceProfileKey: profile.serviceProfileKey,
      vendorType: profile.vendorType,
      freeChangeWindowDays: profile.freeChangeWindowDays,
      lmcAffectedValue: payload.lmcAffectedValue,
      existingBaseServiceFee: rev.baseServiceFeeSnapshot + rev.acceptedLmcModifierCumulative,
      emOverrideClass: payload.emOverrideClass,
      emOverrideReason: payload.emOverrideReason,
      isInFreeChangeWindow: payload.isInFreeChangeWindow,
    },
    rules
  );

  const lmcReq = {
    lmcId: generateISTId("LMC"),
    requestedBy: lmcEval.requestedBy,
    summary: payload.summary || "Booking Scope Change",
    affectedLines: payload.affectedLines || [],
    primitives: payload.primitives || {},
    urgencyTier: lmcEval.urgency.tier,
    dependencyTier: lmcEval.dependency.tier,
    derivedClass: lmcEval.classification.derivedClass,
    effectiveClass: lmcEval.classification.effectiveClass,
    emOverrideReason: lmcEval.classification.emOverrideReason,
    lmcAffectedValue: lmcEval.math.lmcAffectedValue,
    waivedByFreeWindow: lmcEval.freeChangeWindow.waivedByFreeWindow,
    internalLmcModifier: lmcEval.math.internalLmcModifier,
    consolidatedServiceFee: lmcEval.customerPresentation.consolidatedServiceFee,
    status: lmcEval.requestedBy === "ADMIN" ? "QUOTED_TO_CUSTOMER" : "PENDING_REVIEW",
    createdAt: new Date(),
  };

  booking.lmcRequests = [...(booking.lmcRequests || []), lmcReq];
  return { lmcRequest: lmcReq, evaluation: lmcEval };
}
