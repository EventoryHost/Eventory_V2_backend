import { POLICY_RULES_V1 } from "./policyRules.v1.js";
import { round2 } from "../../utils/money.js";

/**
 * COMMITMENT STATE (C0-C5) & EVIDENCE SERVICE
 *
 * Manages internal commitment progression (C0 OPEN -> C5 COMPLETED) from factual
 * vendor prompts and aggregates EM-verified CommitmentFloor figures.
 */

export const COMMITMENT_STATES = ["C0", "C1", "C2", "C3", "C4", "C5"];

const EVENT_TYPE_TARGET_STATE = {
  BOOKING_CONFIRMED: "C1",
  SLOT_RESERVED: "C1",
  SCOPE_OR_MENU_LOCKED: "C2",
  CUSTOM_FABRICATION_STARTED: "C2",
  RIDER_OR_LAYOUT_SIGNED: "C2",
  MATERIALS_OR_PERISHABLES_PROCURED: "C3",
  MISE_EN_PLACE_OR_PACKED: "C3",
  CREW_OR_TRAVEL_LOCKED: "C3",
  EXECUTION_STARTED: "C4",
  EXECUTION_COMPLETED: "C5",
};

export function getCommitmentDefinitions(vendorType = "Decorator", rules = {}) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const map = v2.commitmentStagesByVendorType?.[vendorType] || v2.commitmentStagesByVendorType?.Decorator || {};
  return COMMITMENT_STATES.map((code) => ({
    code,
    label:
      code === "C0"
        ? "OPEN"
        : code === "C1"
          ? "RESERVED"
          : code === "C2"
            ? "COMMITTED"
            : code === "C3"
              ? "LOCKED"
              : code === "C4"
                ? "EXECUTION"
                : "COMPLETED",
    description: map[code] || "",
  }));
}

export function deriveNextCommitmentState(currentState = "C0", eventType = "") {
  const target = EVENT_TYPE_TARGET_STATE[eventType] || null;
  if (!target) return currentState || "C0";
  const curIdx = COMMITMENT_STATES.indexOf(currentState || "C0");
  const nxtIdx = COMMITMENT_STATES.indexOf(target);
  return nxtIdx > curIdx ? target : currentState;
}

/**
 * Aggregate verified vs pending CommitmentFloor totals across CommitmentEvents.
 * Only EM-verified (`VERIFIED` or `PARTIALLY_VERIFIED`) events contribute to
 * financial CommitmentFloor protection.
 */
export function summarizeCommitmentEvents(events = [], affectedLineIds = null) {
  let verifiedIrreversibleCost = 0;
  let approvedReservationLoss = 0;
  let executedValue = 0;
  let pendingClaimedAmount = 0;
  let highestState = "C0";

  for (const ev of events) {
    if (!ev) continue;
    if (ev.toState && COMMITMENT_STATES.indexOf(ev.toState) > COMMITMENT_STATES.indexOf(highestState)) {
      highestState = ev.toState;
    }
    if (Array.isArray(affectedLineIds) && affectedLineIds.length > 0 && ev.bookingLineId) {
      if (!affectedLineIds.includes(String(ev.bookingLineId))) continue;
    }
    const status = String(ev.verificationStatus || "PENDING").toUpperCase();
    const claimed = Number(ev.amount || 0);
    const verified = Number(ev.verifiedAmount != null ? ev.verifiedAmount : status === "VERIFIED" ? claimed : 0);

    if (status === "PENDING") {
      pendingClaimedAmount += claimed;
      continue;
    }
    if (status !== "VERIFIED" && status !== "PARTIALLY_VERIFIED") continue;

    if (ev.costCategory === "IRREVERSIBLE_COST") verifiedIrreversibleCost += verified;
    else if (ev.costCategory === "RESERVATION_LOSS") approvedReservationLoss += verified;
    else if (ev.costCategory === "EXECUTED_VALUE") executedValue += verified;
  }

  return {
    highestState,
    verifiedIrreversibleCost: round2(verifiedIrreversibleCost),
    approvedReservationLoss: round2(approvedReservationLoss),
    executedValue: round2(executedValue),
    rawCommitmentFloor: round2(verifiedIrreversibleCost + approvedReservationLoss + executedValue),
    pendingClaimedAmount: round2(pendingClaimedAmount),
  };
}

export default {
  COMMITMENT_STATES,
  getCommitmentDefinitions,
  deriveNextCommitmentState,
  summarizeCommitmentEvents,
};
