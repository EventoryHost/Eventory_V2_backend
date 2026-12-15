import { round2 } from "../../utils/money.js";
import { POLICY_RULES_V1 } from "./policyRules.v1.js";

/**
 * PERCENTILE & REBOOKABILITY ZONE ENGINE
 *
 * Implements Excel-compatible PERCENTILE.INC over historical lead_time_days
 * (`eventDate - bookingCreatedAt`) and derives the 6-tier Rebookability Zone
 * (`R0..R5`) at cancellation/change time.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Exact Excel PERCENTILE.INC(values, q) over a numeric array. */
export function percentileInc(values, q) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (!(q >= 0 && q <= 1)) throw new Error("Quantile q must be in [0, 1]");
  const sorted = values
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  if (!sorted.length) return null;
  if (sorted.length === 1) return round2(sorted[0]);
  const pos = q * (sorted.length - 1);
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return round2(sorted[lower]);
  const weight = pos - lower;
  return round2(sorted[lower] + weight * (sorted[upper] - sorted[lower]));
}

/**
 * Compute lead-time percentiles (P25, P50, P75) from booking/CSV records.
 * Accepts either explicit `leadTimeDays` / `lead_time_days` OR
 * (`bookingCreatedAt` / `booking_created_at`, `eventAt` / `event_at`).
 */
export function computeLeadTimeStats(records = []) {
  const leadDays = [];
  for (const r of records) {
    if (r == null) continue;
    const explicit = r.leadTimeDays ?? r.lead_time_days;
    if (explicit != null && explicit !== "" && Number.isFinite(Number(explicit))) {
      const val = Number(explicit);
      if (val >= 0) leadDays.push(val);
      continue;
    }
    const created = r.bookingCreatedAt ?? r.booking_created_at ?? r.createdAt;
    const eventAt = r.eventAt ?? r.event_at ?? r.eventDate;
    if (!created || !eventAt) continue;
    const diffDays = (new Date(eventAt).getTime() - new Date(created).getTime()) / DAY_MS;
    if (Number.isFinite(diffDays) && diffDays >= 0) {
      leadDays.push(round2(diffDays));
    }
  }

  leadDays.sort((a, b) => a - b);
  const n = leadDays.length;
  return {
    sampleSize: n,
    minDays: n ? leadDays[0] : null,
    maxDays: n ? leadDays[n - 1] : null,
    p25Days: percentileInc(leadDays, 0.25),
    p50Days: percentileInc(leadDays, 0.5),
    p75Days: percentileInc(leadDays, 0.75),
    meanDays: n ? round2(leadDays.reduce((s, d) => s + d, 0) / n) : null,
  };
}

/** Group records by serviceProfileKey (falling back to vendorType or 'default') and compute stats. */
export function computeLeadTimeStatsByProfile(records = []) {
  const buckets = new Map();
  for (const r of records) {
    if (!r) continue;
    const key = String(
      r.serviceProfileKey ?? r.service_profile_key ?? r.serviceProfile ?? r.vendorType ?? r.vendor_type ?? "default"
    ).trim() || "default";
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(r);
  }
  const byProfile = {};
  for (const [key, list] of buckets.entries()) {
    byProfile[key] = computeLeadTimeStats(list);
  }
  return byProfile;
}

/** Resolve active service profile thresholds from rules, vendorType, or explicit override. */
export function resolveServiceProfile({ serviceProfileKey, vendorType, customPercentiles, rules }) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const key =
    serviceProfileKey ||
    (vendorType && v2.defaultProfileByVendorType?.[vendorType]) ||
    "decorator_standard";
  const base = v2.serviceProfiles?.[key] || {
    key,
    label: key,
    vendorType: vendorType || null,
    defaultFms: "M",
    p25Days: 2,
    p50Days: 3,
    p75Days: 5,
    source: "FALLBACK",
  };
  const p25 = customPercentiles?.p25Days != null ? Number(customPercentiles.p25Days) : base.p25Days;
  const p50 = customPercentiles?.p50Days != null ? Number(customPercentiles.p50Days) : base.p50Days;
  const p75 = customPercentiles?.p75Days != null ? Number(customPercentiles.p75Days) : base.p75Days;
  return {
    ...base,
    p25Days: p25,
    p50Days: Math.max(p25, p50),
    p75Days: Math.max(p25, p50, p75),
  };
}

/**
 * Determine Rebookability Zone R0..R5:
 *   R5: executionStarted (C4/C5) or explicit execution phase
 *   R4: pre-execution very late window (hoursRemaining <= r4CutoffHours, default 24h)
 *   R3: daysRemaining < P25 (and hoursRemaining > r4CutoffHours)
 *   R2: P25 <= daysRemaining < P50
 *   R1: P50 <= daysRemaining < P75
 *   R0: daysRemaining >= P75
 */
export function classifyRebookabilityZone(
  {
    daysRemaining = null,
    hoursRemaining = null,
    eventAt = null,
    asOf = new Date(),
    executionStarted = false,
    commitmentState = null,
    serviceProfileKey = null,
    vendorType = null,
    customPercentiles = null,
  },
  rules
) {
  const v2 = rules?.v2Policy || POLICY_RULES_V1;
  const profile = resolveServiceProfile({ serviceProfileKey, vendorType, customPercentiles, rules });
  const r4CutoffHours = Number(v2.rebookability?.r4CutoffHours ?? 24);

  let hrs = hoursRemaining != null ? Number(hoursRemaining) : null;
  let days = daysRemaining != null ? Number(daysRemaining) : null;
  if (hrs == null && days != null) hrs = days * 24;
  if (days == null && hrs != null) days = hrs / 24;
  if (hrs == null && eventAt != null) {
    hrs = (new Date(eventAt).getTime() - new Date(asOf).getTime()) / HOUR_MS;
    days = hrs / 24;
  }
  if (days == null || !Number.isFinite(days)) days = 0;
  if (hrs == null || !Number.isFinite(hrs)) hrs = days * 24;

  const isExec = Boolean(executionStarted) || commitmentState === "C4" || commitmentState === "C5";
  let zone;
  let reason;

  if (isExec) {
    zone = "R5";
    reason = "Service execution has started or completed (C4/C5).";
  } else if (hrs <= r4CutoffHours) {
    zone = "R4";
    reason = `Within pre-execution event-eve cutoff (<= ${r4CutoffHours}h remaining).`;
  } else if (days < profile.p25Days) {
    zone = "R3";
    reason = `${round2(days)}d remaining is below P25 (${profile.p25Days}d) for ${profile.label}.`;
  } else if (days < profile.p50Days) {
    zone = "R2";
    reason = `${round2(days)}d remaining is between P25 (${profile.p25Days}d) and P50 (${profile.p50Days}d).`;
  } else if (days < profile.p75Days) {
    zone = "R1";
    reason = `${round2(days)}d remaining is between P50 (${profile.p50Days}d) and P75 (${profile.p75Days}d).`;
  } else {
    zone = "R0";
    reason = `${round2(days)}d remaining meets/exceeds P75 (${profile.p75Days}d).`;
  }

  return {
    zone,
    daysRemaining: round2(days),
    hoursRemaining: round2(hrs),
    r4CutoffHours,
    executionStarted: isExec,
    profile,
    reason,
  };
}

export default {
  percentileInc,
  computeLeadTimeStats,
  computeLeadTimeStatsByProfile,
  resolveServiceProfile,
  classifyRebookabilityZone,
};
