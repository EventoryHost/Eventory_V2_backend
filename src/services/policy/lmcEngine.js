import { round2 } from "../../utils/money.js";
import { POLICY_RULES_V1 } from "./policyRules.v1.js";
import { classifyRebookabilityZone } from "./percentileService.js";

/**
 * LAST-MILE CHANGE (LMC) PRIMITIVES, CLASSIFICATION & MODIFIER ENGINE
 *
 * Maps factual operational facts (never manual tier picks from vendors) to:
 *   Urgency Tier (U0..U3) x Dependency Tier (D0..D3) -> LMC Class (NONE..CRITICAL)
 *
 * Formula:
 *   InternalLMCModifier = isInFreeChangeWindow
 *     ? 0
 *     : MIN(maxPctOfAffectedValue * LMCAffectedValue, CLAMP(LMCAffectedValue * TypeRate, Min, Max))
 */

const num = (v, fallback = 0) => {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const HOUR_MS = 60 * 60 * 1000;

export function determineUrgencyTier(
  { daysRemaining = null, hoursRemaining = null, eventAt = null, asOf = new Date(), affectsServiceReadyBy = false },
  rules = {}
) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const cutoffs = v2.lmc?.urgencyCutoffsDays || { U0MinDaysExclusive: 7, U1MinDaysInclusive: 4, U2MinHoursExclusive: 24 };

  let hrs = hoursRemaining != null ? num(hoursRemaining, null) : null;
  let days = daysRemaining != null ? num(daysRemaining, null) : null;
  if (hrs == null && days != null) hrs = days * 24;
  if (days == null && hrs != null) days = hrs / 24;
  if (hrs == null && eventAt != null) {
    hrs = (new Date(eventAt).getTime() - new Date(asOf).getTime()) / HOUR_MS;
    days = hrs / 24;
  }
  if (days == null) days = 0;
  if (hrs == null) hrs = days * 24;

  let tier = "U0";
  let reason = `${round2(days)}d before event (> ${cutoffs.U0MinDaysExclusive}d) and readiness deadline unaffected.`;

  if (affectsServiceReadyBy || hrs <= cutoffs.U2MinHoursExclusive || days < 1) {
    tier = "U3";
    reason = affectsServiceReadyBy
      ? "Change shifts the agreed service_ready_by / event-ready deadline."
      : `Within critical final window (<= ${cutoffs.U2MinHoursExclusive}h or same-day).`;
  } else if (days < cutoffs.U1MinDaysInclusive) {
    tier = "U2";
    reason = `${round2(days)}d before event (between >24h and <4 days).`;
  } else if (days <= cutoffs.U0MinDaysExclusive) {
    tier = "U1";
    reason = `${round2(days)}d before event (4-7 days window).`;
  }

  return { tier, daysRemaining: round2(days), hoursRemaining: round2(hrs), reason };
}

export function determineDependencyTier({
  affectsOtherLinesSameVendor = false,
  affectsPowerOrVenueAccess = false,
  linkedSiblingServicesImpactedCount = 0,
  onCriticalPath = false,
  requiresNewPerishablesOrSpecialistCrew = false,
} = {}) {
  const siblings = Math.max(0, Math.floor(num(linkedSiblingServicesImpactedCount, 0)));

  if (siblings >= 2 || onCriticalPath) {
    return {
      tier: "D3",
      reason: onCriticalPath
        ? "Change affects multi-vendor critical path / synchronized show cues."
        : `Affects ${siblings} sibling services in the customer order.`,
    };
  }
  if (siblings === 1 || affectsPowerOrVenueAccess) {
    return {
      tier: "D2",
      reason: affectsPowerOrVenueAccess
        ? "Requires re-coordinating venue access, rigging slots, or power supply."
        : "Coordinates with 1 sibling service in the same event order.",
    };
  }
  if (affectsOtherLinesSameVendor || requiresNewPerishablesOrSpecialistCrew) {
    return {
      tier: "D1",
      reason: "Affects multiple lines/crews or fresh procurement within the same vendor booking.",
    };
  }
  return {
    tier: "D0",
    reason: "Isolated scope change on a single line item without cross-service dependency.",
  };
}

export function evaluateLmc(input = {}, rules = {}) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const urgency = determineUrgencyTier(input, rules);
  const dependency = determineDependencyTier(input);

  const matrixClass = v2.lmc?.matrix?.[urgency.tier]?.[dependency.tier] || "SIMPLE";
  const emOverride = input.emOverrideClass ? String(input.emOverrideClass).toUpperCase() : null;
  const effectiveClass =
    emOverride && v2.lmc?.classes?.[emOverride] ? emOverride : matrixClass;

  const classRule = v2.lmc?.classes?.[effectiveClass] || { code: effectiveClass, label: effectiveClass, rate: 0, min: 0, max: 0 };
  const lmcAffectedValue = Math.max(0, num(input.lmcAffectedValue, 0));

  // Determine Free Change Window eligibility (only customer-requested eligible changes waive internal LMC modifier)
  const requestedBy = String(input.requestedBy || "CUSTOMER").toUpperCase();
  const zoneInfo = classifyRebookabilityZone(
    {
      daysRemaining: urgency.daysRemaining,
      hoursRemaining: urgency.hoursRemaining,
      serviceProfileKey: input.serviceProfileKey,
      vendorType: input.vendorType,
      customPercentiles: input.customPercentiles,
    },
    rules
  );

  const eligibleZones = v2.freeChangeWindow?.eligibleZones || ["R0"];
  const pkgFreeDays = input.freeChangeWindowDays != null ? num(input.freeChangeWindowDays, null) : null;
  const inFreeChangeWindow =
    input.isInFreeChangeWindow != null
      ? Boolean(input.isInFreeChangeWindow)
      : requestedBy === "CUSTOMER" &&
        (pkgFreeDays != null
          ? urgency.daysRemaining >= pkgFreeDays
          : eligibleZones.includes(zoneInfo.zone));

  const waivedByFreeWindow = inFreeChangeWindow && requestedBy === "CUSTOMER" && effectiveClass !== "NONE";
  const rate = Number(classRule.rate ?? 0);
  const minAmt = Number(classRule.min ?? 0);
  const maxAmt = Number(classRule.max ?? 0);
  const maxPct = Number(v2.lmc?.maxPctOfAffectedValue ?? 0.1);

  const percentageAmount = round2(lmcAffectedValue * rate);
  const clampedAmount = effectiveClass === "NONE" ? 0 : round2(Math.min(maxAmt, Math.max(minAmt, percentageAmount)));
  const safetyCapAmount = round2(lmcAffectedValue * maxPct);
  const rawLmcModifier = round2(Math.min(safetyCapAmount, clampedAmount));
  const internalLmcModifier = waivedByFreeWindow || requestedBy !== "CUSTOMER" ? 0 : rawLmcModifier;

  const existingBaseServiceFee = Math.max(0, num(input.existingBaseServiceFee, 0));
  const consolidatedServiceFee = round2(existingBaseServiceFee + internalLmcModifier);

  return {
    version: v2.version || "POL-1.0",
    requestedBy,
    urgency,
    dependency,
    zoneAtRequest: zoneInfo.zone,
    classification: {
      derivedClass: matrixClass,
      effectiveClass,
      overriddenByEm: Boolean(emOverride && emOverride !== matrixClass),
      emOverrideReason: input.emOverrideReason || null,
      label: classRule.label,
    },
    freeChangeWindow: {
      inFreeChangeWindow,
      waivedByFreeWindow,
    },
    math: {
      lmcAffectedValue,
      typeRate: rate,
      typeRatePct: round2(rate * 100),
      minRupees: minAmt,
      maxRupees: maxAmt,
      percentageAmount,
      clampedAmount,
      safetyCapPct: round2(maxPct * 100),
      safetyCapAmount,
      uncappedPreWaiverModifier: rawLmcModifier,
      internalLmcModifier,
    },
    customerPresentation: {
      existingBaseServiceFee,
      internalLmcModifierAdded: internalLmcModifier,
      consolidatedServiceFee,
      displayNote: v2.lmc?.customerFacingNote,
      requiresCustomerExplicitAcceptance: true,
    },
  };
}

export default { determineUrgencyTier, determineDependencyTier, evaluateLmc };
