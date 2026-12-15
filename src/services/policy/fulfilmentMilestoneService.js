import { POLICY_RULES_V1 } from "./policyRules.v1.js";

/**
 * FULFILMENT MILESTONES & RECOVERY OVERLAY SERVICE
 *
 * Completely decoupled from internal C0-C5 financial commitment states.
 * Tracks real physical progress across Before-Event and On-Event-Day stages,
 * preserving physical truth even when an event is overlaid with AT_RISK / RECOVERY_IN_PROGRESS.
 */

const CUSTOMER_PREFIX_BY_TYPE = {
  VenueProvider: "Venue",
  Decorator: "Decor",
  Caterer: "Catering",
  PAV: "Production & AV",
  DJArtist: "DJ / Artist",
  MakeupArtist: "Makeup & Styling",
};

export function getMilestoneCatalog(vendorType = "Decorator", rules = {}) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const serviceLabel = CUSTOMER_PREFIX_BY_TYPE[vendorType] || "Service";
  return (v2.fulfilmentMilestones || []).map((m) => ({
    ...m,
    customerMessage: buildCustomerMilestoneCopy(m.key, serviceLabel, vendorType),
  }));
}

export function buildCustomerMilestoneCopy(key, serviceLabel, vendorType) {
  switch (key) {
    case "BOOKING_CONFIRMED":
      return `${serviceLabel} booking is confirmed and your date slot is reserved.`;
    case "SCOPE_LOCKED":
      return `Final ${serviceLabel.toLowerCase()} specifications and event timeline are locked.`;
    case "PREPARATION_STARTED":
      if (vendorType === "Caterer") return "Kitchen prep and ingredient sourcing are underway for your menu.";
      if (vendorType === "Decorator") return "Materials, structures, and floral prep have started.";
      if (vendorType === "PAV" || vendorType === "DJArtist") return "Sound, lighting, and show equipment have been staged and tested.";
      if (vendorType === "MakeupArtist") return "Styling kit, shade schedule, and travel plan are ready.";
      return `${serviceLabel} preparation has started ahead of your event.`;
    case "DISPATCHED":
      return `Your ${serviceLabel.toLowerCase()} team is on the way to the venue.`;
    case "ARRIVED":
      return `Your ${serviceLabel.toLowerCase()} team has checked in at the venue.`;
    case "ON_SITE_HANDOVER":
      return `Site access and setup handover completed for ${serviceLabel.toLowerCase()}.`;
    case "EXECUTION_STARTED":
      return `${serviceLabel} setup and live execution are now underway.`;
    case "SERVICE_READY":
      return `${serviceLabel} is set up and marked ready for your inspection.`;
    case "CUSTOMER_READY_CONFIRMED":
      return `Thank you for confirming ${serviceLabel.toLowerCase()} readiness.`;
    case "SERVICE_COMPLETED":
      return `Main ${serviceLabel.toLowerCase()} delivery is complete.`;
    case "TEARDOWN_STARTED":
      return `${serviceLabel} pack-down and clearing has started.`;
    case "TEARDOWN_COMPLETED":
      return `${serviceLabel} teardown is complete.`;
    default:
      return `${serviceLabel} status updated.`;
  }
}

export function recordFulfilmentMilestone({ current = {}, key, actorRole = "VENDOR", proofUrl = null, notes = null, at = new Date(), rules = {} }) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const catalog = v2.fulfilmentMilestones || [];
  const def = catalog.find((m) => m.key === key);
  if (!def) throw new Error(`Unknown fulfilment milestone key: ${key}`);

  const milestones = Array.isArray(current.milestones) ? [...current.milestones] : [];
  const existingIdx = milestones.findIndex((m) => m.key === key);
  const entry = {
    key: def.key,
    phase: def.phase,
    label: def.label,
    completedAt: at,
    actorRole,
    proofUrl,
    notes,
  };
  if (existingIdx >= 0) milestones[existingIdx] = entry;
  else milestones.push(entry);

  return {
    ...current,
    stage: def.key,
    milestones,
    legacyPatch: def.legacyField ? { [def.legacyField]: at } : {},
    triggeredCommitmentState: def.triggersCommitment || null,
  };
}

export default {
  getMilestoneCatalog,
  buildCustomerMilestoneCopy,
  recordFulfilmentMilestone,
};
