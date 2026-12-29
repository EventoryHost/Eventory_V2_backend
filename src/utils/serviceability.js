import fs from "fs";
import { flattenServiceAreas, normalizeServiceAreas } from "./serviceAreas.js";

/**
 * Location serviceability — the PDP's "is this vendor available at my
 * location" check (added 2026-09-21).
 *
 * Two layers:
 *  1. PLATFORM: Eventory only operates in the Delhi NCR pincodes listed in
 *     src/data/serviceablePincodes.json (194 pincodes across Delhi,
 *     Gurugram, Faridabad, Noida/Greater Noida (Gautam Buddha Nagar) and
 *     Ghaziabad — scraped from indelhincr.com/PinCode.aspx, the list the
 *     product owner named as the source of truth). Any pincode outside it is
 *     non-serviceable, for every vendor.
 *  2. VENDOR: the vendor's own `serviceAreas` (picked in vendor onboarding,
 *     "What is your Service area?" — `[{ area, sublocalities }]`, see
 *     utils/serviceAreas.js). There is no pincode/radius data on the vendor
 *     side, so a vendor area is matched to a pincode by NAME: an area with no
 *     localities covers every pincode in that city/region; a locality covers
 *     pincodes whose post-office/area names contain it (e.g. "Sector 18" ->
 *     "Sector 18 Noida"), falling back to its area's city when no post office
 *     carries the locality's name. A vendor with NO serviceAreas declared has stated no
 *     restriction, so they are treated as serving the whole platform region
 *     (flagged as basis NO_AREAS_DECLARED, not silently presented as a
 *     confirmed match) — 279 of 304 prod vendors are in this state today.
 */
const PINCODES = JSON.parse(fs.readFileSync(new URL("../data/serviceablePincodes.json", import.meta.url), "utf8"));

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// (state, district) -> the city label a vendor's "city" chip would use.
function cityOf(info) {
  if (info.state === "DELHI") return "Delhi";
  if (info.district === "GURUGRAM") return "Gurugram";
  if (info.district === "FARIDABAD") return "Faridabad";
  if (info.district === "GHAZIABAD") return "Ghaziabad";
  if (info.district === "GAUTAM BUDDHA NAGAR") return "Noida";
  return info.district;
}

// Vendor UI has Delhi region chips ("South Delhi", "Old Delhi", ...) — map
// them to the Delhi districts in the dataset.
const DELHI_REGION_CHIPS = {
  "south delhi": ["SOUTH", "SOUTH EAST", "SOUTH WEST"],
  "north delhi": ["NORTH", "NORTH WEST", "NORTH EAST"],
  "central delhi": ["CENTRAL", "WEST"],
  "old delhi": ["CENTRAL", "NORTH"],
  "new delhi": ["NEW DELHI"],
};

// Area chips spelled differently from the dataset's city labels.
const AREA_ALIASES = { gurgaon: "gurugram" };

export function extractPincode(text) {
  const m = String(text || "").match(/(?<!\d)(\d{6})(?!\d)/);
  return m ? m[1] : null;
}

// serviceablePincodes.json's Delhi entries store the district as just the
// bare compass-direction name ("CENTRAL", "SOUTH EAST", "SHAHDARA", ...) —
// `state` carries "DELHI" separately, so the district alone doesn't say
// Delhi at all. Every other state's districts are already real, standalone
// place names (FARIDABAD, GURUGRAM, GHAZIABAD, GAUTAM BUDDHA NAGAR) that
// read fine on their own in the dropdown. REAL BUG (reported): this showed
// as a bare "CENTRAL" / "WEST" row with nothing indicating it's a Delhi
// district. "NEW DELHI" already names itself, so it's left alone.
function districtDisplayLabel(info) {
  if (info.state === "DELHI" && !info.district.includes("DELHI")) {
    return `${info.district} DELHI`;
  }
  return info.district;
}

/**
 * Distinct, alphabetically sorted district DISPLAY labels across the whole
 * serviceable dataset — e.g. "CENTRAL DELHI", "SOUTH WEST DELHI",
 * "GAUTAM BUDDHA NAGAR" — derived from the raw admin-district names on
 * indelhincr.com/PinCode.aspx (the dataset's source) and in
 * serviceablePincodes.json's own `district` field, with "DELHI" appended to
 * the bare Delhi ones (see districtDisplayLabel above) so each sorts and
 * reads correctly on its own. This is the raw admin-district level, NOT the
 * 5 collapsed city labels cityOf() derives for the vendor-serviceability
 * match — the navbar's district picker wants every real district, not the
 * coarser city grouping.
 */
export function listServiceableCities() {
  const districts = new Set(Object.values(PINCODES).map(districtDisplayLabel));
  return [...districts].sort();
}

// Search index for the PDP location box: one row per (pincode, area name),
// built once from the same dataset the serviceability check uses.
// Post-office suffixes in the dataset ("Indira Park B.O", "Dwarka Sec-6 S.O") mean
// nothing to a customer, so they are dropped from what is shown and matched.
const cleanAreaName = (area) => String(area).replace(/\s+(?:B\.?\s?O|S\.?\s?O|H\.?\s?O|G\.?\s?P\.?\s?O)\.?$/i, "").trim();

const LOCATION_INDEX = Object.entries(PINCODES).flatMap(([pincode, info]) =>
  [...new Set(info.areas.map(cleanAreaName))].filter(Boolean).map((area) => ({
    pincode,
    area,
    areaNorm: norm(area),
    city: cityOf(info),
    district: districtDisplayLabel(info),
  }))
);

/**
 * Locality / pincode suggestions for what the customer has typed so far, so
 * they can pick "Karol Bagh, Central Delhi, 110005" without knowing the
 * pincode. Matches area names (prefix matches first, then words that start
 * with the text, then anywhere), or pincodes starting with typed digits.
 * Returns at most `limit` rows, never more than one per (area, pincode).
 */
export function searchLocations(query, limit = 8) {
  const raw = String(query || "").trim();
  if (raw.length < 2) return [];

  if (/^\d+$/.test(raw)) {
    return LOCATION_INDEX.filter((row, index, all) => row.pincode.startsWith(raw) && all.findIndex((other) => other.pincode === row.pincode) === index)
      .slice(0, limit)
      .map((row) => ({ label: `${row.pincode}, ${row.district}`, area: row.area, pincode: row.pincode, city: row.city, district: row.district }));
  }

  const q = norm(raw);
  if (!q) return [];
  const scored = [];
  for (const row of LOCATION_INDEX) {
    let score = null;
    if (row.areaNorm === q) score = 0;
    else if (row.areaNorm.startsWith(q)) score = 1;
    else if (row.areaNorm.split(" ").some((word) => word.startsWith(q))) score = 2;
    else if (row.areaNorm.includes(q)) score = 3;
    else if (norm(`${row.area} ${row.district}`).includes(q)) score = 4;
    if (score !== null) scored.push({ row, score });
  }
  scored.sort((a, b) => a.score - b.score || a.row.area.localeCompare(b.row.area));
  return scored.slice(0, limit).map(({ row }) => ({
    label: `${row.area}, ${row.district}, ${row.pincode}`,
    area: row.area,
    pincode: row.pincode,
    city: row.city,
    district: row.district,
  }));
}

export function lookupPincode(pincode) {
  const info = PINCODES[String(pincode || "").trim()];
  if (!info) return null;
  return { pincode: String(pincode).trim(), city: cityOf(info), district: info.district, state: info.state, areas: info.areas };
}

// Locality chips the vendor UI offers (plus legacy ones already in vendor
// data) -> their city. The pincode dataset only carries post-office names, so
// many real localities ("Indirapuram", "Sector 62", "Golf Course Road") match
// no pincode by name. For those, fall back to the CITY the locality belongs
// to — deliberately broader than the vendor meant, reported as basis
// CITY_LEVEL_FALLBACK rather than a precise match.
const LOCALITY_CITY = {
  indirapuram: "Ghaziabad", vasundhara: "Ghaziabad", vaishali: "Ghaziabad", "raj nagar": "Ghaziabad",
  kaushambi: "Ghaziabad", "crossings republik": "Ghaziabad",
  "connaught place": "Delhi", "lajpat nagar": "Delhi", "hauz khas": "Delhi", dwarka: "Delhi", saket: "Delhi", rohini: "Delhi",
  "sector 18": "Noida", "sector 62": "Noida", "sector 63": "Noida", "sector 137": "Noida", "sector 15": "Noida",
  "noida extension": "Noida", "greater noida": "Noida",
  "dlf phase 1": "Gurugram", "sushant lok": "Gurugram", "golf course road": "Gurugram", "sohna road": "Gurugram",
  "mg road": "Gurugram", "sector 56": "Gurugram", "sector 14": "Gurugram",
};

// -> "exact" | "city_fallback" | null
function areaMatchLevel(vendorArea, info) {
  const raw = norm(vendorArea);
  const a = AREA_ALIASES[raw] || raw;
  if (!a) return null;
  if (a === norm(info.city)) return "exact"; // city chip
  if (a === "greater noida" && info.district === "GAUTAM BUDDHA NAGAR") {
    if (info.areas.some((n) => norm(n).includes("greater noida"))) return "exact";
  }
  if (DELHI_REGION_CHIPS[a]) return info.state === "DELHI" && DELHI_REGION_CHIPS[a].includes(info.district) ? "exact" : null;
  if (info.areas.some((n) => norm(n).includes(a))) return "exact";
  if (LOCALITY_CITY[a] && LOCALITY_CITY[a] === info.city) return "city_fallback";
  return null;
}

// An area with no localities covers its whole city/region. With localities,
// only those count — REAL BUG FIXED: this used to fall back to the broad
// area/region match (areaMatchLevel) even when the vendor HAD narrowed to
// specific localities and none of them matched, directly contradicting this
// comment's own stated rule. For a vendor whose declared area is one of the
// DELHI_REGION_CHIPS ("Old Delhi" -> CENTRAL + NORTH districts, "Central
// Delhi" -> CENTRAL + WEST, etc.), that fallback silently widened coverage
// to the ENTIRE district(s) the chip maps to — e.g. a vendor who picked only
// a handful of Old Delhi localities was still shown as serviceable (and
// bookable) for any North Delhi pincode at all, since "Old Delhi" maps to
// both CENTRAL and NORTH. Narrowing to specific localities now actually
// narrows the match, as the comment always said it should.
function entryMatchLevel({ area, sublocalities }, info) {
  if (sublocalities.length === 0) return areaMatchLevel(area, info);
  if (sublocalities.some((s) => info.areas.some((n) => norm(n).includes(norm(s))))) return "exact";
  return null;
}

/**
 * @returns {{platformServiceable:boolean, vendorServiceable:boolean|null,
 * serviceable:boolean, reason:string|null, basis:string|null, location:object|null}}
 */
export function checkServiceability(pincode, vendorServiceAreas) {
  const info = lookupPincode(pincode);
  if (!info) {
    return { platformServiceable: false, vendorServiceable: null, serviceable: false, reason: "OUTSIDE_SERVICE_REGION", basis: null, location: null };
  }
  const location = { pincode: info.pincode, city: info.city, district: info.district, state: info.state, areas: info.areas };
  const declared = normalizeServiceAreas(vendorServiceAreas);
  if (declared.length === 0) {
    return { platformServiceable: true, vendorServiceable: true, serviceable: true, reason: null, basis: "NO_AREAS_DECLARED", location };
  }
  const levels = declared.map((entry) => entryMatchLevel(entry, info)).filter(Boolean);
  const matched = levels.length > 0;
  return {
    platformServiceable: true,
    vendorServiceable: matched,
    serviceable: matched,
    reason: matched ? null : "VENDOR_DOES_NOT_SERVE_AREA",
    basis: !matched ? null : levels.includes("exact") ? "SERVICE_AREA_MATCH" : "CITY_LEVEL_FALLBACK",
    location,
  };
}

// For the "vendor provides service at" list: the vendor's own names, flat,
// split into areas and localities, plus the structured entries.
export function describeVendorAreas(serviceAreas) {
  const areas = normalizeServiceAreas(serviceAreas);
  return {
    all: flattenServiceAreas(areas),
    cities: areas.map((e) => e.area),
    localities: areas.flatMap((e) => e.sublocalities),
    areas,
  };
}

const LOCATION_MESSAGES = {
  PINCODE_REQUIRED: "Add the event's 6-digit pincode, or pick one of the vendor's areas, so the location can be checked",
  OUTSIDE_SERVICE_REGION: "Eventory doesn't serve this pincode. It covers Delhi, Gurugram, Faridabad, Noida, Greater Noida and Ghaziabad",
  VENDOR_DOES_NOT_SERVE_AREA: "This vendor doesn't serve this location",
};

/**
 * Whether a vendor serves a typed location, by the pincode in it. Text with no
 * pincode passes only when it is exactly one of the vendor's own areas ("Golf
 * Course Road, Gurugram"), since many of those match no pincode by name.
 */
export function checkVendorLocation(text, vendorServiceAreas) {
  const pincode = extractPincode(text);
  if (pincode) {
    const { serviceable, reason, basis } = checkServiceability(pincode, vendorServiceAreas);
    return { serviceable, reason, basis, message: LOCATION_MESSAGES[reason] ?? null };
  }
  const named = normalizeServiceAreas(vendorServiceAreas).flatMap(({ area, sublocalities }) =>
    sublocalities.length ? sublocalities.map((s) => `${s}, ${area}`) : [area]
  );
  // Stored area names say Gurgaon, the rest of the site says Gurugram.
  const key = (value) => norm(value).replace(/\bgurgaon\b/g, "gurugram");
  const typed = key(text);
  if (typed && named.some((name) => key(name) === typed)) {
    return { serviceable: true, reason: null, basis: "SERVICE_AREA_MATCH", message: null };
  }
  return { serviceable: false, reason: "PINCODE_REQUIRED", basis: null, message: LOCATION_MESSAGES.PINCODE_REQUIRED };
}
