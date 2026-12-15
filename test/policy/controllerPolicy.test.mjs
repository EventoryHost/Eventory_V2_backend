import test from "node:test";
import assert from "node:assert/strict";
import { simulatePolicyEngine, importPercentileCsv } from "../../src/controllers/adminCommercialController.js";
import { RULES_V1 } from "../../src/services/commercial/rules.v1.js";
import {
  buildRevisionLinesFromBooking,
  initializeBookingPolicyState,
  applyCommitmentEventToBooking,
} from "../../src/services/policy/bookingPolicyService.js";
import { evaluateFailureAndReplacement } from "../../src/services/policy/vendorFailureEngine.js";

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data) => {
    res.body = data;
    return res;
  };
  return res;
}

test("simulatePolicyEngine computes FULL_BUNDLE (75/25 cancel + LMC + failure + zone + reference catalog)", async () => {
  const req = {
    body: {
      mode: "FULL_BUNDLE",
      rules: RULES_V1,
      cancellation: {
        initiator: "CUSTOMER",
        actualOwner: "CUSTOMER",
        vendorType: "DJArtist",
        serviceProfileKey: "dj_artist",
        daysRemaining: 10,
        affectedValue: 20000,
        fmsClass: "M",
        verifiedIrreversibleCost: 1000,
        paidServiceComponent: 5000,
        baseFeeSnapshot: 1500,
        baseFeePaid: 1500,
        vendorConfirmed: true,
        vendorAdvancePaid: 3000,
      },
      lmc: {
        daysRemaining: 2,
        affectsServiceReadyBy: true,
        linkedSiblingServicesImpactedCount: 1,
        lmcAffectedValue: 20000,
        existingBaseServiceFee: 1500,
      },
      failure: {
        affectedServiceValue: 20000,
        originalServiceBudget: 20000,
        replacementRequired: true,
        vendorAdvanceReleased: 10000,
        recognisedVendorCost: 2000,
        replacementCost: 24000,
        applicableVendorFailureRecovery: 1000,
      },
      zone: {
        daysRemaining: 10,
        serviceProfileKey: "dj_artist",
      },
    },
  };
  const res = mockRes();
  await simulatePolicyEngine(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  // 10d on dj_artist (P25=5, P50=14) => R2; M/R2 = 20% * 20000 = 4000; residual 3000 -> 75% vendor = 2250 (+1000 floor = 3250)
  assert.equal(res.body.cancellation.scope.worstZone, "R2");
  assert.equal(res.body.cancellation.charges.finalCancellationCharge, 4000);
  assert.equal(res.body.cancellation.allocation.vendorEntitlement, 3250);
  assert.equal(res.body.cancellation.allocation.eventoryCancellationAllocation, 750);
  assert.equal(res.body.lmc.classification.effectiveClass, "CRITICAL");
  assert.equal(res.body.failure.advanceRecovery.unearnedAdvanceRecovery, 8000);
  assert.equal(res.body.failure.failureLiability.finalFailureLiability, 5000); // PREMIUM min(25%, 5000)
  assert.equal(res.body.referenceCatalog.commitmentStages.length, 6);
  assert.equal(res.body.referenceCatalog.fulfilmentMilestones.length, 12);
});

test("importPercentileCsv returns exact PERCENTILE.INC values per profile", async () => {
  const req = {
    body: {
      rows: [1, 2, 2, 3, 3, 4, 5, 5, 7].map((lead_time_days) => ({
        service_profile_key: "decorator_standard",
        lead_time_days,
      })),
    },
  };
  const res = mockRes();
  await importPercentileCsv(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.byProfile.decorator_standard.p25Days, 2);
  assert.equal(res.body.byProfile.decorator_standard.p50Days, 3);
  assert.equal(res.body.byProfile.decorator_standard.p75Days, 5);
});

test("initializeBookingPolicyState & applyCommitmentEventToBooking build revisions and advance C0->C3", () => {
  const booking = {
    pricing: { basePrice: 15000 },
    totalAmount: 19000,
    convenienceFee: 1200,
    eventDate: new Date("2026-12-25T18:00:00Z"),
    selectedAddOns: [{ addOnId: "a1", name: "Cold Pyro", price: 2000, quantity: 2 }],
    packageSnapshot: {
      name: "Royal Entry Decor",
      price: 15000,
      vendorType: "Decorator",
      policyProfile: {
        fmsClass: "M",
        serviceProfileKey: "decorator_custom",
        itemFmsOverrides: [{ itemKey: "a1", label: "Cold Pyro", fmsClass: "S" }],
      },
    },
  };
  const lines = buildRevisionLinesFromBooking(booking, RULES_V1);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].fmsClass, "M");
  assert.equal(lines[1].fmsClass, "S");
  assert.equal(lines[1].value, 4000);

  initializeBookingPolicyState(booking, RULES_V1, { accepted: true });
  assert.equal(booking.currentRevisionNumber, 1);
  assert.equal(booking.acceptedRevisions[0].vendorServiceTotal, 19000);
  assert.equal(booking.commitmentState.currentState, "C1");
  assert.equal(booking.fulfilment.stage, "BOOKING_CONFIRMED");

  const ev = applyCommitmentEventToBooking(booking, {
    eventType: "MATERIALS_OR_PERISHABLES_PROCURED",
    bookingLineId: "base",
    amount: 3500,
    costCategory: "IRREVERSIBLE_COST",
  });
  assert.equal(ev.fromState, "C1");
  assert.equal(ev.toState, "C3");
  assert.equal(ev.verificationStatus, "PENDING");
  assert.equal(booking.commitmentState.currentState, "C3");

  // Ensure direct failure evaluator works for Micro band too
  const microFail = evaluateFailureAndReplacement({
    affectedServiceValue: 3000,
    originalServiceBudget: 3000,
    replacementRequired: true,
    replacementCost: 4200,
  }, RULES_V1);
  assert.equal(microFail.packageBand, "MICRO");
  assert.equal(microFail.failureLiability.finalFailureLiability, 600); // 20% of 3000 < 750 cap
  assert.equal(microFail.replacementProtection.autoReplacementProtection, 750); // min(1200, min(25% of 3000=750, 1000))
});
