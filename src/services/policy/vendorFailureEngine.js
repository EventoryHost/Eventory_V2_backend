import { round2 } from "../../utils/money.js";
import { packageBand } from "../commercial/marketEngine.js";
import { POLICY_RULES_V1 } from "./policyRules.v1.js";

/**
 * VENDOR FAILURE SEVERITY (S1-S4) & AUTOMATIC REPLACEMENT PROTECTION ENGINE
 *
 * Keeps Unearned Vendor Advance Recovery strictly separate from Failure Liability
 * (never merges the two penalties) and guarantees Replacement Protection uses ONLY
 * genuinely collectible / collected vendor recovery.
 */

const num = (v, fallback = 0) => {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Deterministic S1-S4 classification from objective incident primitives. */
export function assessFailureSeverity(input = {}, rules = {}) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const t = v2.failureAndReplacement?.severityThresholds || {
    readyBreachGraceMinutes: 30,
    materialScopePct: 0.15,
    severeScopePct: 0.5,
    noShowHoursBeforeEvent: 2,
  };

  if (input.explicitSeverity && ["S1", "S2", "S3", "S4"].includes(String(input.explicitSeverity).toUpperCase())) {
    const explicit = String(input.explicitSeverity).toUpperCase();
    return {
      severity: explicit,
      derivedFromInputs: false,
      automaticS4: explicit === "S4",
      description: v2.failureAndReplacement?.severityDescriptions?.[explicit] || "",
      reason: "Explicit severity selected.",
    };
  }

  const isNoShowOrAbandoned = Boolean(input.isNoShowOrAbandoned);
  const safetyOrFraudBreach = Boolean(input.safetyOrFraudBreach);
  const replacementRequired = Boolean(input.replacementRequired);
  const recoveryFeasible = input.recoveryFeasible !== false;
  const hoursToEvent = input.hoursToEvent != null ? num(input.hoursToEvent, 999) : 999;
  const arrived = input.arrived !== false;
  const readyBreachMinutes = Math.max(0, num(input.serviceReadyByBreachMinutes, 0));
  const impactedScopePct = Math.max(0, Math.min(1, num(input.impactedScopePct, 0)));
  const unrecoveredDeliverableCount = Math.max(0, Math.floor(num(input.unrecoveredDeliverableCount, 0)));
  const customerImpact = String(input.customerImpact || "LOW").toUpperCase();

  let severity = "S1";
  let reason = "Minor operational issue recovered with minimal impact on primary deliverables.";

  if (
    isNoShowOrAbandoned ||
    safetyOrFraudBreach ||
    (!arrived && hoursToEvent <= t.noShowHoursBeforeEvent && !recoveryFeasible)
  ) {
    severity = "S4";
    reason = isNoShowOrAbandoned
      ? "Confirmed vendor no-show or mid-event abandonment."
      : safetyOrFraudBreach
        ? "Critical safety, compliance, or integrity breach."
        : "Vendor not on site inside emergency cutoff with no self-recovery possible.";
  } else if (
    replacementRequired ||
    impactedScopePct >= t.severeScopePct ||
    (customerImpact === "SEVERE" && unrecoveredDeliverableCount > 0)
  ) {
    severity = "S3";
    reason = replacementRequired
      ? "Vendor failure required external vendor replacement."
      : `Severe unrecovered scope impact (${round2(impactedScopePct * 100)}% of service).`;
  } else if (
    impactedScopePct >= t.materialScopePct ||
    readyBreachMinutes > t.readyBreachGraceMinutes ||
    customerImpact === "HIGH" ||
    unrecoveredDeliverableCount > 0
  ) {
    severity = "S2";
    reason =
      readyBreachMinutes > t.readyBreachGraceMinutes
        ? `Readiness deadline breached by ${readyBreachMinutes}m (> ${t.readyBreachGraceMinutes}m grace).`
        : "Material defect or partial unrecovered variance without full replacement.";
  }

  return {
    severity,
    derivedFromInputs: true,
    automaticS4: severity === "S4",
    description: v2.failureAndReplacement?.severityDescriptions?.[severity] || "",
    reason,
  };
}

/**
 * Evaluate Vendor Failure Liability, Separate Advance Recovery, and Replacement Protection.
 */
export function evaluateFailureAndReplacement(input = {}, rules = {}) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const affectedServiceValue = Math.max(0, num(input.affectedServiceValue ?? input.originalServiceBudget, 0));
  const originalServiceBudget = Math.max(0, num(input.originalServiceBudget ?? affectedServiceValue, 0));

  const band =
    input.packageBand && v2.failureAndReplacement?.bandCeilings?.[input.packageBand]
      ? input.packageBand
      : packageBand(originalServiceBudget, rules?.packageBands ? rules : { packageBands: [
          { min: 0, band: "MICRO" },
          { min: 5000, band: "ENTRY" },
          { min: 10000, band: "CORE" },
          { min: 15000, band: "GROWTH" },
          { min: 20000, band: "PREMIUM" },
          { min: 25000, band: "HIGH" },
          { min: 30000, band: "LARGE" },
          { min: 50000, band: "ENTERPRISE" },
        ] });

  const bandRule = v2.failureAndReplacement?.bandCeilings?.[band] || {
    failurePct: 0.25,
    failureCap: 5000,
    protectPct: 0.25,
    protectCap: 5000,
  };

  const severityAssessment = assessFailureSeverity(input, rules);
  const multiplier = Number(v2.failureAndReplacement?.severityMultipliers?.[severityAssessment.severity] ?? 0.25);

  const rawPctFailure = round2(affectedServiceValue * bandRule.failurePct);
  const failureCeiling = round2(Math.min(rawPctFailure, bandRule.failureCap));
  const grossFailureLiability = round2(failureCeiling * multiplier);

  const requestedWaiver = Math.max(0, num(input.approvedEmergencyWaiver, 0));
  const waiverAllowed =
    severityAssessment.severity !== "S4" || Boolean(input.emergencyWaiverExceptionApproved);
  const approvedEmergencyWaiver = waiverAllowed ? round2(Math.min(grossFailureLiability, requestedWaiver)) : 0;
  const finalFailureLiability = round2(Math.max(0, grossFailureLiability - approvedEmergencyWaiver));

  // Separate Advance Recovery (must NEVER be merged into failure liability)
  const vendorAdvanceReleased = Math.max(0, num(input.vendorAdvanceReleased, 0));
  const recognisedVendorCost = Math.max(0, num(input.recognisedVendorCost, 0));
  const unearnedAdvanceRecovery = round2(Math.max(0, vendorAdvanceReleased - recognisedVendorCost));
  const separateLedgerTotalDueFromVendor = round2(unearnedAdvanceRecovery + finalFailureLiability);

  // Automatic Replacement Protection (ONLY deduct genuinely collected/offsettable recovery)
  const replacementCost = Math.max(0, num(input.replacementCost, 0));
  const collectedOrOffsettableRecovery = Math.max(0, num(input.applicableVendorFailureRecovery, 0));
  const replacementDelta = round2(Math.max(0, replacementCost - originalServiceBudget));
  const uncoveredDelta = round2(Math.max(0, replacementDelta - collectedOrOffsettableRecovery));
  const protectionCapFromPct = round2(originalServiceBudget * bandRule.protectPct);
  const replacementProtectionCap = round2(Math.min(protectionCapFromPct, bandRule.protectCap));
  const autoReplacementProtection = round2(Math.min(uncoveredDelta, replacementProtectionCap));
  const customerUpgradeDifference = round2(Math.max(0, uncoveredDelta - autoReplacementProtection));

  return {
    version: v2.version || "POL-1.0",
    packageBand: band,
    bandRule,
    severityAssessment,
    failureLiability: {
      affectedServiceValue,
      bandFailurePct: round2(bandRule.failurePct * 100),
      bandFailureCap: bandRule.failureCap,
      failureCeiling,
      severityMultiplier: multiplier,
      grossFailureLiability,
      approvedEmergencyWaiver,
      waiverBlockedByS4Rule: severityAssessment.severity === "S4" && requestedWaiver > 0 && !waiverAllowed,
      finalFailureLiability,
    },
    advanceRecovery: {
      vendorAdvanceReleased,
      recognisedVendorCost,
      unearnedAdvanceRecovery,
      ledgerNote: "Advance recovery and S1-S4 failure liability remain strictly separate ledgers.",
      totalVendorRecoverablesReferenceOnly: separateLedgerTotalDueFromVendor,
    },
    replacementProtection: {
      originalServiceBudget,
      replacementCost,
      replacementDelta,
      applicableCollectedRecovery: collectedOrOffsettableRecovery,
      uncoveredDelta,
      bandProtectPct: round2(bandRule.protectPct * 100),
      bandProtectCap: bandRule.protectCap,
      replacementProtectionCap,
      autoReplacementProtection,
      customerOrOpsUncoveredGap: customerUpgradeDifference,
    },
  };
}

export default { assessFailureSeverity, evaluateFailureAndReplacement };
