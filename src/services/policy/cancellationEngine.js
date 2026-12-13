import { round2 } from "../../utils/money.js";
import { POLICY_RULES_V1 } from "./policyRules.v1.js";
import { classifyRebookabilityZone } from "./percentileService.js";

/**
 * V2 CANCELLATION & 75/25 SETTLEMENT ENGINE
 *
 * Pure deterministic engine evaluating:
 *   1. Attribution Matrix (Initiator x ActualOwner)
 *   2. Per-line PolicyCharge = AffectedValue * MatrixRate(FMS, RebookabilityZone)
 *   3. Verified CommitmentFloor = MIN(AffectedValue, VerifiedIrreversible + ApprovedReservationLoss + ExecutedValue)
 *   4. FinalCancellationCharge = MIN(AffectedValue, MAX(PolicyCharge, CommitmentFloor))
 *   5. Vendor Entitlement (100% CommitmentFloor + 75% residual; zero normal commission deduction)
 *   6. Eventory Cancellation Allocation (25% residual)
 *   7. Separate Service Fee Retention (0% / 50% / 75% / 100% + 100% Accepted LMC)
 *   8. Separate Customer Refund vs Customer Receivable & Vendor Advance Recovery vs Balance Payable
 */

const num = (v, fallback = 0) => {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const ZONE_ORDER = ["R0", "R1", "R2", "R3", "R4", "R5"];

function worstZoneOf(zones) {
  let maxIdx = 0;
  for (const z of zones) {
    const idx = ZONE_ORDER.indexOf(z);
    if (idx > maxIdx) maxIdx = idx;
  }
  return ZONE_ORDER[maxIdx] || "R0";
}

export function evaluateCancellation(input = {}, rules = {}) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const initiator = String(input.initiator || "CUSTOMER").toUpperCase();
  const actualOwner = String(input.actualOwner || initiator || "CUSTOMER").toUpperCase();
  const attributionKey = `${initiator}/${actualOwner}`;

  const vendorConfirmed = input.vendorConfirmed !== false;
  const bookingTotalServiceValue = Math.max(0, num(input.bookingTotalServiceValue ?? input.affectedValue, 0));

  // Normalize lines (supports partial multi-line cancellations OR single scope cancellation)
  const rawLines =
    Array.isArray(input.affectedLines) && input.affectedLines.length > 0
      ? input.affectedLines
      : [
          {
            lineId: input.lineId || "line_1",
            label: input.label || "Selected Scope",
            value: num(input.affectedValue, 0),
            fmsClass: input.fmsClass || "M",
            zone: input.zone || null,
            serviceProfileKey: input.serviceProfileKey || null,
            vendorType: input.vendorType || null,
            customPercentiles: input.customPercentiles || null,
            daysRemaining: input.daysRemaining,
            hoursRemaining: input.hoursRemaining,
            executionStarted: input.executionStarted,
            commitmentState: input.commitmentState,
          },
        ];

  const evaluatedLines = rawLines.map((line, idx) => {
    const value = Math.max(0, num(line.value, 0));
    const fmsClass = ["F", "M", "S"].includes(String(line.fmsClass || "M").toUpperCase())
      ? String(line.fmsClass).toUpperCase()
      : "M";

    const zoneResult = line.zone
      ? { zone: String(line.zone).toUpperCase(), reason: "Explicit zone override", profile: null }
      : classifyRebookabilityZone(
          {
            daysRemaining: line.daysRemaining ?? input.daysRemaining,
            hoursRemaining: line.hoursRemaining ?? input.hoursRemaining,
            eventAt: line.eventAt ?? input.eventAt,
            asOf: line.asOf ?? input.asOf,
            executionStarted: line.executionStarted ?? input.executionStarted,
            commitmentState: line.commitmentState ?? input.commitmentState,
            serviceProfileKey: line.serviceProfileKey ?? input.serviceProfileKey,
            vendorType: line.vendorType ?? input.vendorType,
            customPercentiles: line.customPercentiles ?? input.customPercentiles,
          },
          rules
        );

    const matrixRate = Number(v2.fmsMatrix?.[fmsClass]?.[zoneResult.zone] ?? 0);
    const linePolicyCharge = round2(value * matrixRate);

    return {
      lineId: line.lineId || `line_${idx + 1}`,
      label: line.label || `Item ${idx + 1}`,
      value,
      fmsClass,
      zone: zoneResult.zone,
      zoneReason: zoneResult.reason,
      matrixRate,
      matrixRatePct: round2(matrixRate * 100),
      policyCharge: linePolicyCharge,
    };
  });

  const affectedValue = round2(evaluatedLines.reduce((s, l) => s + l.value, 0));
  const rawPolicyCharge = round2(evaluatedLines.reduce((s, l) => s + l.policyCharge, 0));
  const worstZone = evaluatedLines.length ? worstZoneOf(evaluatedLines.map((l) => l.zone)) : "R0";

  // Verified Commitment Floor components
  const verifiedIrreversibleCost = Math.max(0, num(input.verifiedIrreversibleCost, 0));
  const approvedReservationLoss = Math.max(0, num(input.approvedReservationLoss, 0));
  const executedValue = Math.max(0, num(input.executedValue, 0));
  const rawCommitmentFloor = round2(verifiedIrreversibleCost + approvedReservationLoss + executedValue);
  const commitmentFloor = round2(Math.min(affectedValue, rawCommitmentFloor));

  // Payment & Advance state (separate from liability calculation!)
  const paidServiceComponent = Math.max(0, num(input.paidServiceComponent, 0));
  const baseFeeSnapshot = Math.max(0, num(input.baseFeeSnapshot, 0));
  const baseFeePaid = Math.max(0, num(input.baseFeePaid, 0));
  const acceptedLmcModifier = Math.max(0, num(input.acceptedLmcModifier, 0));
  const lmcModifierPaid = Math.max(0, num(input.lmcModifierPaid, 0));
  const otherApprovedRefunds = Math.max(0, num(input.otherApprovedRefunds, 0));
  const vendorAdvancePaid = Math.max(0, num(input.vendorAdvancePaid, 0));

  // Fee cancellation fraction (defaults to full 1.0 unless explicit partial cancel proportion supplied)
  const isPartial =
    Boolean(input.isPartial) || (bookingTotalServiceValue > 0 && affectedValue < bookingTotalServiceValue);
  const feeCancelRatio =
    input.feeCancelRatio != null
      ? Math.max(0, Math.min(1, num(input.feeCancelRatio, 1)))
      : isPartial
        ? 0 // partial scope removals normally adjust fee on remaining booking unless closing booking
        : 1;

  // Attribution handling
  let treatment = "CUSTOMER_STANDARD";
  let workflowAction = "STANDARD_CANCELLATION";
  let manualReviewRequired = false;
  let customerResponsibilityShare = 1;
  const notes = [];

  if (actualOwner === "VENDOR") {
    treatment = "NO_CUSTOMER_PENALTY_VENDOR_FAULT";
    workflowAction = "TRIGGER_VENDOR_FAILURE_AND_REPLACEMENT";
    customerResponsibilityShare = 0;
    notes.push("Vendor-attributable failure: zero customer penalty; trigger failure & replacement workflow.");
  } else if (actualOwner === "EVENTORY") {
    treatment = "NO_CUSTOMER_PENALTY_EVENTORY_FAULT";
    workflowAction = "EVENTORY_RECOVERY_OR_REFUND";
    customerResponsibilityShare = 0;
    notes.push("Eventory-attributable issue: zero customer penalty; refund & recovery handled by Eventory.");
  } else if (actualOwner === "SHARED") {
    treatment = "SHARED_EVIDENCE_SPLIT";
    workflowAction = "SHARED_FAULT_REVIEW";
    if (input.sharedCustomerResponsibilityPct == null || input.sharedCustomerResponsibilityPct === "") {
      manualReviewRequired = true;
      customerResponsibilityShare = 0;
      notes.push("SHARED responsibility has no default 50/50 split; supply evidence-backed percentage.");
    } else {
      customerResponsibilityShare = Math.max(0, Math.min(100, num(input.sharedCustomerResponsibilityPct, 0))) / 100;
      notes.push(`Shared responsibility applied at ${round2(customerResponsibilityShare * 100)}% customer share from evidence.`);
    }
  } else if (actualOwner === "EXTERNAL") {
    treatment = "EXTERNAL_FORCE_MAJEURE";
    workflowAction = "EMERGENCY_POLICY_OR_MANUAL_REVIEW";
    if (input.approvedEmergencyCustomerPct == null || input.approvedEmergencyCustomerPct === "") {
      manualReviewRequired = true;
      customerResponsibilityShare = 0;
      notes.push("External/Force Majeure has no universal automatic waiver; requires emergency policy or manual review.");
    } else {
      customerResponsibilityShare = Math.max(0, Math.min(100, num(input.approvedEmergencyCustomerPct, 0))) / 100;
      notes.push(`Emergency policy override applied at ${round2(customerResponsibilityShare * 100)}% customer charge share.`);
    }
  }

  // Final Cancellation Charge & 75/25 Split
  let policyCharge = rawPolicyCharge;
  let finalCancellationCharge = 0;
  let appliedCommitmentFloor = commitmentFloor;

  if (actualOwner === "CUSTOMER") {
    finalCancellationCharge = round2(Math.min(affectedValue, Math.max(policyCharge, commitmentFloor)));
  } else if (actualOwner === "SHARED" || actualOwner === "EXTERNAL") {
    const weightedPolicy = round2(policyCharge * customerResponsibilityShare);
    const weightedFloor = round2(commitmentFloor * customerResponsibilityShare);
    policyCharge = weightedPolicy;
    appliedCommitmentFloor = weightedFloor;
    finalCancellationCharge = round2(Math.min(affectedValue, Math.max(weightedPolicy, weightedFloor)));
  } else {
    // Vendor or Eventory fault -> Customer charged 0.
    // Vendor may only receive earned/verified value if explicitly approved by Ops in vendor/Eventory fault edge cases.
    policyCharge = 0;
    finalCancellationCharge = 0;
    appliedCommitmentFloor = actualOwner === "VENDOR" && !input.allowVendorCostRecoveryOnFault ? 0 : commitmentFloor;
  }

  // Residual split (75% Vendor / 25% Eventory)
  const vendorSharePct = Number(v2.residualSplit?.vendorShare ?? 0.75);
  const residualCharge = round2(Math.max(0, finalCancellationCharge - appliedCommitmentFloor));
  const vendorCommitmentEntitlement =
    actualOwner === "CUSTOMER" || actualOwner === "SHARED" || actualOwner === "EXTERNAL"
      ? appliedCommitmentFloor
      : round2(num(input.approvedVendorEarnedOnFault, 0));
  const vendorResidualEntitlement = round2(residualCharge * vendorSharePct);
  const vendorEntitlement = round2(vendorCommitmentEntitlement + vendorResidualEntitlement);
  const eventoryCancellationAllocation =
    actualOwner === "CUSTOMER" || actualOwner === "SHARED" || actualOwner === "EXTERNAL"
      ? round2(Math.max(0, finalCancellationCharge - vendorEntitlement))
      : 0;

  // Service Fee retention (separate calculation from F/M/S!)
  let feeRetentionRate = 0;
  if (actualOwner === "CUSTOMER" && vendorConfirmed && feeCancelRatio > 0) {
    feeRetentionRate = Number(v2.serviceFeeRetention?.[worstZone] ?? 0);
  } else if ((actualOwner === "SHARED" || actualOwner === "EXTERNAL") && vendorConfirmed && feeCancelRatio > 0) {
    feeRetentionRate = round2(Number(v2.serviceFeeRetention?.[worstZone] ?? 0) * customerResponsibilityShare);
  } else {
    feeRetentionRate = 0; // Vendor fault, Eventory fault, unconfirmed vendor, or partial line removal keeping main booking open
  }

  const effectiveBaseFeePortion = round2(baseFeeSnapshot * feeCancelRatio);
  const effectiveBaseFeePaidPortion = round2(baseFeePaid * feeCancelRatio);
  const baseFeeRetained = round2(Math.min(round2(effectiveBaseFeePortion * feeRetentionRate), effectiveBaseFeePaidPortion));
  const lmcFeeRetained =
    actualOwner === "VENDOR" || actualOwner === "EVENTORY" || feeCancelRatio === 0
      ? 0
      : round2(
          Math.min(
            acceptedLmcModifier * Number(v2.serviceFeeRetention?.acceptedLmcRetention ?? 1),
            lmcModifierPaid
          )
        );
  const feeRetained = round2(baseFeeRetained + lmcFeeRetained);
  const baseFeeRefund = round2(Math.max(0, effectiveBaseFeePaidPortion - baseFeeRetained));
  const lmcFeeRefund = round2(Math.max(0, lmcModifierPaid * feeCancelRatio - lmcFeeRetained));
  const feeRefund = round2(baseFeeRefund + lmcFeeRefund);

  // Customer Settlement
  const serviceRefund = round2(Math.max(0, paidServiceComponent - finalCancellationCharge));
  const serviceReceivable = round2(Math.max(0, finalCancellationCharge - paidServiceComponent));
  const totalRefund = round2(serviceRefund + feeRefund + otherApprovedRefunds);

  // Vendor Advance Reconciliation (separate from Failure Liability!)
  const advanceDiff = round2(vendorAdvancePaid - vendorEntitlement);
  const unearnedAdvanceRecovery = advanceDiff > 0 ? advanceDiff : 0;
  const vendorBalancePayable = advanceDiff < 0 ? round2(-advanceDiff) : 0;

  return {
    version: v2.version || "POL-1.0",
    attribution: {
      initiator,
      actualOwner,
      key: attributionKey,
      treatment,
      workflowAction,
      manualReviewRequired,
      customerResponsibilityPct: round2(customerResponsibilityShare * 100),
      notes,
    },
    scope: {
      isPartial,
      affectedValue,
      bookingTotalServiceValue,
      worstZone,
      lines: evaluatedLines,
    },
    charges: {
      policyCharge,
      rawCommitmentFloor,
      commitmentFloor: appliedCommitmentFloor,
      finalCancellationCharge,
    },
    allocation: {
      residualSplit: {
        vendorPct: round2(vendorSharePct * 100),
        eventoryPct: round2((1 - vendorSharePct) * 100),
      },
      vendorCommitmentEntitlement,
      residualCharge,
      vendorResidualEntitlement,
      vendorEntitlement,
      eventoryCancellationAllocation,
      commissionDeductedFromCancellation: 0,
    },
    serviceFee: {
      vendorConfirmed,
      feeCancelRatio,
      retentionRate: feeRetentionRate,
      retentionRatePct: round2(feeRetentionRate * 100),
      baseFeeRetained,
      lmcFeeRetained,
      feeRetained,
      baseFeeRefund,
      lmcFeeRefund,
      feeRefund,
    },
    customerSettlement: {
      paidServiceComponent,
      serviceRefund,
      serviceReceivable,
      feeRefund,
      otherApprovedRefunds,
      totalRefund,
    },
    vendorSettlement: {
      vendorAdvancePaid,
      vendorEntitlement,
      unearnedAdvanceRecovery,
      vendorBalancePayable,
    },
  };
}

export default { evaluateCancellation };
