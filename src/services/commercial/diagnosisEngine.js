import { RULES_V1 } from "./rules.v1.js";
import { evaluatePublication } from "./publicationEngine.js";

/**
 * Explains a package review that did not come out APPROVED_FIXED, so the EM
 * can see what is wrong and what to change instead of a bare reason code.
 *
 * For every reason code it returns:
 *   - numbers: the figures behind it (customer price vs market, fee needed vs
 *     limit, the cost that dominates Eventory's minimum …)
 *   - fields: the Package.commercial keys to look at (the admin highlights them)
 *   - fixes: single-value changes that were TESTED by re-running the review
 *     with that one value changed — only fixes that clear the reason are kept
 *
 * Pure: takes the same input evaluatePublication took, writes nothing.
 */

// Largest vendor-price cut a suggested fix may ask for.
const MAX_PRICE_CUT = 0.3;

const OUTCOME_RANK ={ PRICE_REVIEW_REQUIRED: 0, QUOTE_ONLY: 1, APPROVED_FIXED: 2 };

// MRER parts an EM can recognise; the biggest one is called out.
const COST_KEYS = ["ops", "mct", "pg", "zeroPayReserve", "payout", "communication"];

function rerun(input, change, rules) {
  const pkg = { ...input.pkg, ...change };
  // Vendor GST moves with the vendor price (same rate).
  if (change.vendorB2BPrice != null && input.pkg.vendorB2BPrice > 0 && input.pkg.vendorGst) {
    pkg.vendorGst = Math.round(((input.pkg.vendorGst * change.vendorB2BPrice) / input.pkg.vendorB2BPrice) * 100) / 100;
  }
  return evaluatePublication({ ...input, pkg }, rules);
}

/** Keeps a candidate fix only if it clears `code` and does not make the outcome worse. */
function tryFix(input, result, code, change, rules) {
  const after = rerun(input, change, rules);
  if (after.reasonCodes.includes(code)) return null;
  if (OUTCOME_RANK[after.outcome] < OUTCOME_RANK[result.outcome]) return null;
  const price = after.snapshot?.bestCasePrices?.ADVANCE_PAY_BOOK ?? Object.values(after.snapshot?.bestCasePrices || {})[0];
  return {
    change,
    outcome: after.outcome,
    customerPrice: price?.customerPrice ?? null,
    otherReasons: after.reasonCodes,
  };
}

/**
 * Largest/smallest whole-rupee value of `field` (between lo and hi) that clears
 * `code`, assuming the check is monotonic in that field. null if none does.
 */
function searchValue(input, result, code, field, lo, hi, { wantHighest }, rules) {
  const clears = (v) => !rerun(input, { [field]: v }, rules).reasonCodes.includes(code);
  if (wantHighest ? !clears(lo) : !clears(hi)) return null;
  let a = lo;
  let b = hi;
  while (b - a > 1) {
    const mid = Math.floor((a + b) / 2);
    if (clears(mid) === wantHighest) a = mid;
    else b = mid;
  }
  return wantHighest ? a : b;
}

function biggestCost(mrer) {
  if (!mrer) return null;
  return COST_KEYS.map((key) => ({ key, amount: mrer[key] || 0 }))
    .filter((c) => c.amount > 0)
    .sort((x, y) => y.amount - x.amount)[0] ?? null;
}

function bestCaseFor(result, mode) {
  const prices = result.snapshot?.bestCasePrices || {};
  return mode ? prices[mode] : prices.ADVANCE_PAY_BOOK ?? Object.values(prices)[0] ?? null;
}

const explain = {
  CPCI_ABOVE_LIMIT(input, result, rules) {
    const p = bestCaseFor(result);
    const median = input.pkg.marketPriceMedian;
    const maxPct = rules.cpciBands.find((b) => b.band === "PREMIUM")?.max ?? 5;
    const limitPrice = Math.floor(median * (1 + maxPct / 100));
    const cost = biggestCost(p?.mrer);
    const negotiation = input.pkg.negotiationMode ?? "NONE";
    const fixes = [];
    if (negotiation !== "NONE") {
      const f = tryFix(input, result, "CPCI_ABOVE_LIMIT", { negotiationMode: "NONE" }, rules);
      if (f) fixes.push(f);
    }
    const neededMedian = Math.ceil(p.customerPrice / (1 + maxPct / 100));
    const fm = tryFix(input, result, "CPCI_ABOVE_LIMIT", { marketPriceMedian: neededMedian }, rules);
    if (fm) fixes.push(fm);
    // A lower vendor price is only worth suggesting if it's a realistic ask.
    const b2b = searchValue(input, result, "CPCI_ABOVE_LIMIT", "vendorB2BPrice", 1, input.pkg.vendorB2BPrice, { wantHighest: true }, rules);
    if (b2b != null && b2b < input.pkg.vendorB2BPrice && b2b >= input.pkg.vendorB2BPrice * (1 - MAX_PRICE_CUT)) {
      const fb = tryFix(input, result, "CPCI_ABOVE_LIMIT", { vendorB2BPrice: b2b }, rules);
      if (fb) fixes.push(fb);
    }
    return {
      numbers: {
        customerPrice: p.customerPrice,
        marketPriceMedian: median,
        limitPrice,
        limitPct: maxPct,
        abovePct: p.cpci?.cpci ?? null,
        vendorPrice: p.vendorPrice,
        serviceFeeInclGst: p.serviceFeeInclGst,
        opsCost: p.mrer?.ops ?? 0,
        negotiationMode: negotiation,
        biggestCost: cost,
      },
      fields: [
        ...(p.mrer?.ops > 0 ? ["negotiationMode"] : []),
        "marketPriceMedian",
        "vendorB2BPrice",
      ],
      fixes,
    };
  },

  FEE_CEILING_BREACH(input, result, rules) {
    const modes = Object.keys(result.snapshot?.bestCasePrices || {});
    const mode = modes.includes("ADVANCE_PAY_BOOK") ? "ADVANCE_PAY_BOOK" : modes[0];
    const p = bestCaseFor(result, mode);
    const limits = rules.serviceFee.modeLimits[mode];
    const negotiation = input.pkg.negotiationMode ?? "NONE";
    const fixes = [];
    if (negotiation !== "NONE") {
      const f = tryFix(input, result, "FEE_CEILING_BREACH", { negotiationMode: "NONE" }, rules);
      if (f) fixes.push(f);
    }
    // A higher vendor price spreads the fixed costs: find the lowest that fits.
    const b2b = searchValue(input, result, "FEE_CEILING_BREACH", "vendorB2BPrice", input.pkg.vendorB2BPrice, input.pkg.vendorB2BPrice * 20, { wantHighest: false }, rules);
    if (b2b != null) {
      const fb = tryFix(input, result, "FEE_CEILING_BREACH", { vendorB2BPrice: b2b }, rules);
      if (fb) fixes.push(fb);
    }
    return {
      numbers: {
        bookingMode: mode,
        feeNeeded: p?.economicFloor ?? null,
        feeLimit: p?.modeCeilingFee ?? null,
        feeLimitPct: limits?.ceiling ?? null,
        vendorPrice: p?.vendorPrice ?? input.pkg.vendorB2BPrice,
        opsCost: p?.mrer?.ops ?? 0,
        negotiationMode: negotiation,
        biggestCost: biggestCost(p?.mrer),
      },
      fields: [...(p?.mrer?.ops > 0 ? ["negotiationMode"] : []), "vendorB2BPrice", "bookingModesSupported"],
      fixes,
    };
  },

  WEAK_PCI(input, result, rules) {
    const fixes = [];
    const verified = input.pkg.verifiedVendorB2CPrice;
    if (verified > 0) {
      const f = tryFix(input, result, "WEAK_PCI", { vendorB2BPrice: verified }, rules);
      if (f) fixes.push(f);
    }
    return {
      numbers: { vendorPrice: input.pkg.vendorB2BPrice, verifiedVendorB2CPrice: verified },
      fields: ["vendorB2BPrice", "verifiedVendorB2CPrice", "b2cPriceVerified"],
      fixes,
    };
  },

  CRITICALITY_NOT_APPROVED(input, result, rules) {
    const fixes = ["CRITICAL", "NON_CRITICAL"]
      .map((v) => tryFix(input, result, "CRITICALITY_NOT_APPROVED", { eventoryApprovedCriticality: v }, rules))
      .filter(Boolean);
    return { numbers: {}, fields: ["eventoryApprovedCriticality"], fixes };
  },

  VENDOR_MINIMUM_INFO_MISSING(input) {
    return {
      numbers: {
        bookingsLast12Months: input.vendorInputs?.bookingsLast12Months ?? null,
        yearsOfOperation: input.vendorInputs?.yearsOfOperation ?? null,
      },
      fields: [],
      vendorFix: true,
      fixes: [],
    };
  },

  MISSING_B2B() {
    return { numbers: {}, fields: ["vendorB2BPrice"], fixes: [] };
  },

  QUOTE_BELOW_CORE(input, result, rules) {
    const coreMin = rules.packageBands.find((b) => b.band === rules.quoteMinBand)?.min ?? null;
    return {
      numbers: { vendorPrice: input.pkg.vendorB2BPrice, quoteMinPrice: coreMin },
      fields: ["bookingModesSupported", "vendorB2BPrice"],
      fixes: [],
    };
  },
};

/**
 * @param input   what evaluatePublication was called with, plus optional
 *                vendorInputs { bookingsLast12Months, yearsOfOperation } as read
 * @param result  its result
 * @returns {Array<{ code, numbers, fields, fixes, vendorFix? }>} — empty when approved
 */
export function diagnosePublication(input, result, rules = RULES_V1) {
  if (result.outcome === "APPROVED_FIXED") return [];
  return (result.reasonCodes || []).map((code) => {
    try {
      const detail = explain[code]?.(input, result, rules) ?? { numbers: {}, fields: [], fixes: [] };
      return { code, ...detail };
    } catch (err) {
      return { code, numbers: {}, fields: [], fixes: [], error: err.message };
    }
  });
}
