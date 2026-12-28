import { evaluateCancellation } from "./cancellationEngine.js";
import { resolveBookingPolicyProfile } from "./bookingPolicyService.js";
import { getActiveRules } from "../commercial/ruleSetService.js";

/**
 * Pre-booking cancellation schedule.
 *
 * Runs the real cancellation engine once per "days before the event" value,
 * for a unit amount with nothing paid and nothing committed, and groups the
 * consecutive days that cost the same into tiers. It adds no policy logic of
 * its own: every percentage here is produced by evaluateCancellation().
 *
 * What it deliberately leaves out: vendor commitments made after booking can
 * raise the final charge above these percentages (the engine's commitment
 * floor). That is only known per booking, so cancellation-preview stays the
 * source of truth once a booking exists.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LOOKAHEAD_DAYS = 400;
const UNIT = 100;

const utcDay = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

export async function buildCancellationSchedule({ vendorType, policyProfile, eventDate, now = new Date(), rules = null }) {
  const activeRules = rules || (await getActiveRules());
  const profile = resolveBookingPolicyProfile(
    { packageSnapshot: { vendorType, policyProfile: policyProfile || {} } },
    activeRules
  );

  const eventDay = utcDay(eventDate);
  const today = utcDay(now);
  const daysToEvent = Math.round((eventDay - today) / DAY_MS);
  const lookahead = Math.min(Math.max(daysToEvent, 0), MAX_LOOKAHEAD_DAYS);

  const at = (days) => {
    const r = evaluateCancellation(
      {
        initiator: "CUSTOMER",
        actualOwner: "CUSTOMER",
        vendorConfirmed: true,
        bookingTotalServiceValue: UNIT,
        affectedLines: [
          {
            lineId: "schedule",
            value: UNIT,
            fmsClass: profile.fmsClass,
            serviceProfileKey: profile.serviceProfileKey,
            vendorType: profile.vendorType,
            daysRemaining: days,
            hoursRemaining: days * 24,
          },
        ],
        paidServiceComponent: UNIT,
        baseFeeSnapshot: UNIT,
        baseFeePaid: UNIT,
      },
      activeRules
    );
    return {
      zone: r.scope.worstZone,
      chargePercent: r.charges.finalCancellationCharge,
      refundPercent: Math.max(0, UNIT - r.charges.finalCancellationCharge),
      serviceFeeRetentionPercent: r.serviceFee.retentionRatePct,
    };
  };

  // Walk from the earliest day (most days before the event) down to the event
  // day, starting a new tier whenever the engine's answer changes.
  const tiers = [];
  for (let days = lookahead; days >= 0; days -= 1) {
    const v = at(days);
    const last = tiers[tiers.length - 1];
    if (last && last.zone === v.zone && last.chargePercent === v.chargePercent && last.serviceFeeRetentionPercent === v.serviceFeeRetentionPercent) {
      last.daysBeforeEventTo = days;
    } else {
      tiers.push({ ...v, daysBeforeEventFrom: days, daysBeforeEventTo: days });
    }
  }

  const shaped = tiers.map((t) => ({
    zone: t.zone,
    refundPercent: t.refundPercent,
    chargePercent: t.chargePercent,
    serviceFeeRetentionPercent: t.serviceFeeRetentionPercent,
    daysBeforeEventFrom: t.daysBeforeEventFrom,
    daysBeforeEventTo: t.daysBeforeEventTo,
    // Cancelling on any date from `validFrom` to `validUntil` falls in this tier.
    validFrom: isoDay(eventDay - t.daysBeforeEventFrom * DAY_MS),
    validUntil: isoDay(eventDay - t.daysBeforeEventTo * DAY_MS),
  }));

  return {
    version: activeRules?.v2Policy?.version || "POL-1.0",
    eventDate: isoDay(eventDay),
    daysToEvent,
    fmsClass: profile.fmsClass,
    serviceProfileKey: profile.serviceProfileKey,
    // The tier that applies if the customer cancelled today (last one when the event is today or past).
    currentTierIndex: shaped.length ? 0 : null,
    tiers: shaped,
  };
}

export default { buildCancellationSchedule };
