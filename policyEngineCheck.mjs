/**
 * V2 Policy Engine pure verification check — tests:
 *   1. PERCENTILE.INC & R0-R5 zone mapping (handbook dataset & cross-service comparison)
 *   2. Cancellation PolicyCharge vs CommitmentFloor + Partial Cancellations
 *   3. 75/25 Vendor/Eventory Residual Split override + zero commission deduction
 *   4. Service Fee Retention (0/50/75/100% + 100% accepted LMC) & Paid vs Receivable math
 *   5. Attribution Matrix (CUSTOMER/CUSTOMER, CUSTOMER/VENDOR, VENDOR/VENDOR, SHARED, EXTERNAL)
 *   6. LMC Primitives -> U0-U3 x D0-D3 -> Class + 10% cap + clamp + Free Change Window
 *   7. Failure Severity S1-S4, Band Ceilings, Separate Advance Recovery, Replacement Protection
 *   8. C0-C5 & Fulfilment Milestone catalogs per vendorType
 *
 * Run:
 *   node policyEngineCheck.mjs
 */
import { RULES_V1 as R } from "./src/services/commercial/rules.v1.js";
import {
  percentileInc,
  computeLeadTimeStats,
  classifyRebookabilityZone,
} from "./src/services/policy/percentileService.js";
import { evaluateCancellation } from "./src/services/policy/cancellationEngine.js";
import { evaluateLmc } from "./src/services/policy/lmcEngine.js";
import {
  getCommitmentDefinitions,
  deriveNextCommitmentState,
  summarizeCommitmentEvents,
} from "./src/services/policy/commitmentService.js";
import {
  getMilestoneCatalog,
  recordFulfilmentMilestone,
} from "./src/services/policy/fulfilmentMilestoneService.js";
import {
  assessFailureSeverity,
  evaluateFailureAndReplacement,
} from "./src/services/policy/vendorFailureEngine.js";

let pass = 0;
let fail = 0;
const failures = [];
function eq(label, actual, expected, tol = 0.01) {
  const ok =
    typeof expected === "number"
      ? typeof actual === "number" && Math.abs(actual - expected) <= tol
      : JSON.stringify(actual) === JSON.stringify(expected);
  ok ? pass++ : fail++;
  if (!ok) failures.push(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  return ok;
}

// ── 1. PERCENTILE.INC & R0-R5 ───────────────────────────────────────────────
const sampleLeadDays = [1, 2, 2, 3, 3, 4, 5, 5, 7];
eq("P25 of [1,2,2,3,3,4,5,5,7]", percentileInc(sampleLeadDays, 0.25), 2);
eq("P50 of [1,2,2,3,3,4,5,5,7]", percentileInc(sampleLeadDays, 0.5), 3);
eq("P75 of [1,2,2,3,3,4,5,5,7]", percentileInc(sampleLeadDays, 0.75), 5);

const dateStats = computeLeadTimeStats([
  { bookingCreatedAt: "2026-11-01T00:00:00Z", eventAt: "2026-11-06T00:00:00Z" },
  { leadTimeDays: 1 },
  { leadTimeDays: 2 },
  { leadTimeDays: 2 },
  { leadTimeDays: 3 },
  { leadTimeDays: 3 },
  { leadTimeDays: 4 },
  { leadTimeDays: 5 },
  { leadTimeDays: 7 },
]);
eq("lead time stats sampleSize", dateStats.sampleSize, 9);
eq("lead time stats P75", dateStats.p75Days, 5);

// 10 days before event across 3 profiles
eq(
  "10d decorator_standard -> R0",
  classifyRebookabilityZone({ daysRemaining: 10, serviceProfileKey: "decorator_standard" }, R).zone,
  "R0"
);
eq(
  "10d decorator_custom -> R1",
  classifyRebookabilityZone({ daysRemaining: 10, serviceProfileKey: "decorator_custom" }, R).zone,
  "R1"
);
eq(
  "10d photographer_wedding -> R3",
  classifyRebookabilityZone({ daysRemaining: 10, serviceProfileKey: "photographer_wedding" }, R).zone,
  "R3"
);
eq(
  "18h decorator_standard -> R4",
  classifyRebookabilityZone({ hoursRemaining: 18, serviceProfileKey: "decorator_standard" }, R).zone,
  "R4"
);
eq(
  "executionStarted -> R5",
  classifyRebookabilityZone({ daysRemaining: 10, executionStarted: true, serviceProfileKey: "decorator_standard" }, R).zone,
  "R5"
);

// ── 2. Cancellation Matrix, Partial Cancel & 75/25 Override ──────────────────
const partial = evaluateCancellation(
  {
    initiator: "CUSTOMER",
    actualOwner: "CUSTOMER",
    bookingTotalServiceValue: 20000,
    isPartial: true,
    affectedLines: [{ lineId: "dec_1", label: "Mandap Floral Arch", value: 10000, fmsClass: "S", zone: "R2" }],
    verifiedIrreversibleCost: 1000,
    paidServiceComponent: 5000,
    vendorAdvancePaid: 3000,
  },
  R
);
eq("Partial Strict/R2 PolicyCharge", partial.charges.policyCharge, 3500);
eq("Partial CommitmentFloor", partial.charges.commitmentFloor, 1000);
eq("Partial FinalCancellationCharge", partial.charges.finalCancellationCharge, 3500);
// Vendor gets 100% of floor (1000) + 75% of residual (2500 * 0.75 = 1875) => 2875; Eventory gets 625
eq("75/25 Vendor entitlement", partial.allocation.vendorEntitlement, 2875);
eq("75/25 Eventory allocation", partial.allocation.eventoryCancellationAllocation, 625);
eq("Partial ServiceRefund (5000 - 3500)", partial.customerSettlement.serviceRefund, 1500);
eq("Advance Recovery (3000 paid - 2875 earned)", partial.vendorSettlement.unearnedAdvanceRecovery, 125);

// Underpaid receivable scenario: FinalCharge 6000 > PaidService 4000
const receivableCase = evaluateCancellation(
  {
    initiator: "CUSTOMER",
    actualOwner: "CUSTOMER",
    affectedValue: 10000,
    fmsClass: "S",
    zone: "R3", // 60% = 6000
    verifiedIrreversibleCost: 2000,
    paidServiceComponent: 4000,
    baseFeeSnapshot: 1000,
    baseFeePaid: 1000,
    acceptedLmcModifier: 300,
    lmcModifierPaid: 300,
    vendorConfirmed: true,
    vendorAdvancePaid: 2000,
  },
  R
);
eq("Receivable FinalCharge", receivableCase.charges.finalCancellationCharge, 6000);
eq("ServiceRefund when underpaid", receivableCase.customerSettlement.serviceRefund, 0);
eq("ServiceReceivable (6000 - 4000)", receivableCase.customerSettlement.serviceReceivable, 2000);
eq("ServiceFee R3 retention 100%", receivableCase.serviceFee.baseFeeRetained, 1000);
eq("LMC Fee retained 100%", receivableCase.serviceFee.lmcFeeRetained, 300);
eq("FeeRefund when R3", receivableCase.serviceFee.feeRefund, 0);
eq("Vendor Balance Payable ((2000 + 0.75*4000) - 2000)", receivableCase.vendorSettlement.vendorBalancePayable, 3000);

// Fee retention R0 unconfirmed vendor -> 0% retention
const unconfirmed = evaluateCancellation(
  {
    initiator: "CUSTOMER",
    actualOwner: "CUSTOMER",
    affectedValue: 20000,
    fmsClass: "F",
    zone: "R0",
    paidServiceComponent: 5000,
    baseFeeSnapshot: 1200,
    baseFeePaid: 1200,
    vendorConfirmed: false,
  },
  R
);
eq("Unconfirmed vendor F/R0 fee retained", unconfirmed.serviceFee.feeRetained, 0);
eq("Unconfirmed vendor F/R0 total refund", unconfirmed.customerSettlement.totalRefund, 6200);

// Attribution: Vendor fault -> 0 customer charge + 0 fee retention
const vendorFault = evaluateCancellation(
  {
    initiator: "CUSTOMER",
    actualOwner: "VENDOR",
    affectedValue: 30000,
    fmsClass: "S",
    zone: "R4",
    paidServiceComponent: 10000,
    baseFeeSnapshot: 1500,
    baseFeePaid: 1500,
    vendorAdvancePaid: 5000,
  },
  R
);
eq("Vendor fault customer charge", vendorFault.charges.finalCancellationCharge, 0);
eq("Vendor fault total customer refund", vendorFault.customerSettlement.totalRefund, 11500);
eq("Vendor fault advance recovery", vendorFault.vendorSettlement.unearnedAdvanceRecovery, 5000);
eq("Vendor fault workflow", vendorFault.attribution.workflowAction, "TRIGGER_VENDOR_FAILURE_AND_REPLACEMENT");

// Attribution: Shared without explicit % requires manual split (no 50/50 default)
const sharedNoSplit = evaluateCancellation({ initiator: "CUSTOMER", actualOwner: "SHARED", affectedValue: 10000, fmsClass: "S", zone: "R3" }, R);
eq("Shared without split flags manualReview", sharedNoSplit.attribution.manualReviewRequired, true);
eq("Shared without split defaults customer share 0", sharedNoSplit.charges.finalCancellationCharge, 0);

// ── 3. LMC Primitives, Classification & Clamps ───────────────────────────────
// U0 (10d) + D0 isolated -> inside R0 Free Change Window (decorator_standard P75=5d) -> 0
const lmcFree = evaluateLmc(
  {
    daysRemaining: 10,
    serviceProfileKey: "decorator_standard",
    lmcAffectedValue: 10000,
    existingBaseServiceFee: 1200,
  },
  R
);
eq("LMC Free Change Window waives fee", lmcFree.math.internalLmcModifier, 0);
eq("LMC Free Change consolidated fee unchanged", lmcFree.customerPresentation.consolidatedServiceFee, 1200);

// U3 (service_ready_by affected) + D2 (1 sibling vendor) -> CRITICAL (2%, 750..2500)
const lmcCritical = evaluateLmc(
  {
    daysRemaining: 5,
    affectsServiceReadyBy: true,
    linkedSiblingServicesImpactedCount: 1,
    lmcAffectedValue: 50000,
    existingBaseServiceFee: 2000,
    isInFreeChangeWindow: false,
  },
  R
);
eq("LMC U3+D2 -> CRITICAL", lmcCritical.classification.effectiveClass, "CRITICAL");
eq("LMC CRITICAL on 50000 -> 1000", lmcCritical.math.internalLmcModifier, 1000);
eq("LMC consolidated service fee -> 3000", lmcCritical.customerPresentation.consolidatedServiceFee, 3000);

// Small LMC change safety cap: 500 * 10% = 50 (< SIMPLE min 100)
const lmcSmall = evaluateLmc(
  {
    daysRemaining: 5, // U1
    lmcAffectedValue: 500,
    isInFreeChangeWindow: false,
  },
  R
);
eq("LMC small ₹500 capped at 10% = 50", lmcSmall.math.internalLmcModifier, 50);

// ── 4. Vendor Failure S1-S4 & Replacement Protection ──────────────────────────
const handbookFailure = evaluateFailureAndReplacement(
  {
    affectedServiceValue: 30000,
    originalServiceBudget: 30000,
    packageBand: "LARGE", // failure cap: min(25% = 7500, 7500) = 7500; protect cap: min(20% = 6000, 7500) = 6000
    replacementRequired: true, // => S3 (100%)
    vendorAdvanceReleased: 15000,
    recognisedVendorCost: 3000,
    replacementCost: 38000, // delta 8000
    applicableVendorFailureRecovery: 4000, // genuinely collected/offsettable recovery
  },
  R
);
eq("Failure S3 classification", handbookFailure.severityAssessment.severity, "S3");
eq("Failure S3 liability (7500)", handbookFailure.failureLiability.finalFailureLiability, 7500);
eq("Separate Advance Recovery (15000 - 3000 = 12000)", handbookFailure.advanceRecovery.unearnedAdvanceRecovery, 12000);
eq("Replacement Delta (38000 - 30000 = 8000)", handbookFailure.replacementProtection.replacementDelta, 8000);
eq("Uncovered Delta (8000 - 4000 = 4000)", handbookFailure.replacementProtection.uncoveredDelta, 4000);
eq("AutoReplacementProtection (min(4000, 6000) = 4000)", handbookFailure.replacementProtection.autoReplacementProtection, 4000);

// S4 blocks normal emergency waiver unless emergencyWaiverExceptionApproved is true
const s4Blocked = evaluateFailureAndReplacement(
  {
    affectedServiceValue: 20000,
    isNoShowOrAbandoned: true,
    approvedEmergencyWaiver: 2000,
    emergencyWaiverExceptionApproved: false,
  },
  R
);
eq("S4 severity", s4Blocked.severityAssessment.severity, "S4");
eq("S4 waiver blocked flag", s4Blocked.failureLiability.waiverBlockedByS4Rule, true);
eq("S4 liability stays full ceiling (min(5000, 5000)=5000)", s4Blocked.failureLiability.finalFailureLiability, 5000);

// ── 5. C0-C5 & Fulfilment Milestones ─────────────────────────────────────────
eq("DJArtist C0-C5 length", getCommitmentDefinitions("DJArtist", R).length, 6);
eq("Next Commitment C0 -> C3 on procure", deriveNextCommitmentState("C0", "MATERIALS_OR_PERISHABLES_PROCURED"), "C3");
const ceSummary = summarizeCommitmentEvents([
  { bookingLineId: "l1", toState: "C2", costCategory: "IRREVERSIBLE_COST", amount: 5000, verifiedAmount: 3500, verificationStatus: "PARTIALLY_VERIFIED" },
  { bookingLineId: "l1", toState: "C3", costCategory: "RESERVATION_LOSS", amount: 2000, verificationStatus: "PENDING" },
]);
eq("Verified floor excludes PENDING", ceSummary.rawCommitmentFloor, 3500);
eq("Pending claimed tracked separately", ceSummary.pendingClaimedAmount, 2000);

const mCat = getMilestoneCatalog("Caterer", R);
eq("Caterer milestone count", mCat.length, 12);
const msNext = recordFulfilmentMilestone({ current: {}, key: "ARRIVED", at: new Date("2026-12-01T10:00:00Z") }, R);
eq("ARRIVED syncs checkedInAt", msNext.legacyPatch.checkedInAt instanceof Date, true);
eq("Severity S1 grace test", assessFailureSeverity({ serviceReadyByBreachMinutes: 15 }, R).severity, "S1");

console.log(`\nPolicy Engine Check: ${pass} passed, ${fail} failed.`);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
