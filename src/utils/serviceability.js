import fs from "fs";
import { flattenServiceAreas, normalizeServiceAreas } from "./serviceAreas.js";
import { SERVICE_AREAS } from "../data/serviceLocalities.js";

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

// ---------------------------------------------------------------------------
// Typeahead search.
//
// The pincode dataset only holds post-office names, written in postal
// shorthand ("Sec 128 Noida", "Sec37 Noida", "Alpha Greater Noida"). Typing
// what a customer actually says ("greater noida sector 4", "greater noida
// west") matched none of them, because the old search needed the whole query
// to appear as one contiguous string inside one post-office name. Three fixes:
//   1. Normalise both sides the same way ("sec-37" / "sec37" / "sector 37").
//   2. Match word by word instead of as one string: every typed word must
//      start some word of the row's name, city or district, in any order.
//   3. Add what customers say but post offices never are: the curated
//      localities vendors serve (Greater Noida West, Gaur City, ...) and
//      "<city> sector N" for sectors with no post office of their own. Those
//      carry their nearest dataset pincode and are marked `approximate`.
// Places no dataset can know (a homestay, a society) are handled by the
// geocoder fallback in utils/locationSearch.js.
// ---------------------------------------------------------------------------

const expandShorthand = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/\bsec(?:tor)?\.?\s*-?\s*(\d+)/g, "sector $1")
    .replace(/\bsec\.?(?=\s|$)/g, "sector")
    .replace(/\bphase\s*-?\s*(\d+)/g, "phase $1");
const normSearch = (s) => norm(expandShorthand(s));

// Names customers use that are not post-office names (or not under the name
// they use) -> the dataset pincode that covers them best.
const SEARCH_ALIASES = [
  { area: "Greater Noida West", also: "noida extension gaur city bisrakh", pincode: "201306" },
  { area: "Noida Extension", also: "greater noida west gaur city", pincode: "201306" },
  { area: "Gaur City", also: "greater noida west noida extension", pincode: "201318" },
  { area: "Knowledge Park", also: "greater noida", pincode: "201310" },
  { area: "Pari Chowk", also: "greater noida", pincode: "201310" },
  { area: "Jaypee Wish Town", also: "noida sector 128", pincode: "201304" },
];

const CITY_ANCHORS = {
  noida: { pincode: "201301", label: "Noida" },
  "greater noida": { pincode: "201310", label: "Greater Noida" },
  gurgaon: { pincode: "122001", label: "Gurugram" },
  gurugram: { pincode: "122001", label: "Gurugram" },
  faridabad: { pincode: "121001", label: "Faridabad" },
  ghaziabad: { pincode: "201001", label: "Ghaziabad" },
};

// Postal shorthand reads oddly to customers: "Sec41 Noida" -> "Sector 41 Noida".
const prettyArea = (area) => String(area).replace(/\bsec\.?\s*-?\s*0*(\d+)/i, "Sector $1");

const buildRow = (pincode, rawArea, { approximate = false, also = "" } = {}) => {
  const info = PINCODES[pincode];
  if (!info) return null;
  const area = prettyArea(rawArea);
  const city = cityOf(info);
  const district = districtDisplayLabel(info);
  const areaNorm = normSearch(area);
  const extraNorm = normSearch(`${city} ${district} ${also} ${info.district === "GAUTAM BUDDHA NAGAR" ? "greater noida gb nagar" : ""}`);
  return {
    pincode,
    area,
    areaNorm,
    areaTokens: areaNorm.split(" "),
    allTokens: `${areaNorm} ${extraNorm}`.split(" "),
    city,
    district,
    approximate,
  };
};

// The vendor-facing curated localities (Indirapuram, Gaur City, Hauz Khas ...) are
// what customers search by, but most are not post-office names. Each takes the
// dataset pincode whose post offices mention it, else its area's main pincode.
const AREA_ANCHOR_PINCODE = {
  gurgaon: "122001", faridabad: "121001", ghaziabad: "201001", noida: "201301", "greater noida": "201310",
  "central delhi": "110005", "south delhi": "110016", "old delhi": "110006", "new delhi": "110001",
};

const POSTAL_ROWS = Object.entries(PINCODES).flatMap(([pincode, info]) =>
  [...new Set(info.areas.map(cleanAreaName))].filter(Boolean).map((area) => buildRow(pincode, area))
);
const tokenKey = (areaNorm) => areaNorm.split(" ").sort().join(" ");
const postalKeys = new Set([...POSTAL_ROWS.map((r) => tokenKey(r.areaNorm)), ...SEARCH_ALIASES.map((a) => tokenKey(normSearch(a.area)))]);

const CURATED_ROWS = SERVICE_AREAS.flatMap(({ area, localities }) =>
  localities.map((locality) => {
    const name = locality.replace(/\s*\(.*?\)\s*$/, "").trim();
    const nameNorm = normSearch(name);
    if (!nameNorm || postalKeys.has(tokenKey(nameNorm))) return null;
    const postal = POSTAL_ROWS.find((r) => r.areaNorm.includes(nameNorm));
    const pincode = postal?.pincode ?? AREA_ANCHOR_PINCODE[area.toLowerCase()];
    return pincode ? buildRow(pincode, locality, { approximate: !postal, also: area }) : null;
  })
);

const LOCATION_INDEX = [
  ...POSTAL_ROWS,
  ...CURATED_ROWS,
  ...SEARCH_ALIASES.map((a) => buildRow(a.pincode, a.area, { approximate: true, also: a.also })),
].filter(Boolean);

// Rows for "<city> sector N" when no post office carries that sector.
function sectorRow(q) {
  const m = q.match(/^(?:(greater noida|noida|gurgaon|gurugram|faridabad|ghaziabad)\s+)?sector (\d{1,3})(?:\s+(greater noida|noida|gurgaon|gurugram|faridabad|ghaziabad))?$/);
  if (!m) return null;
  const cityKey = m[1] || m[3];
  const anchor = cityKey && CITY_ANCHORS[cityKey];
  if (!anchor) return null;
  return buildRow(anchor.pincode, `Sector ${m[2]}, ${anchor.label}`, { approximate: true });
}

// Every typed word must start one of the row's words. The first typed word
// that matched is the best signal; fully matching the area's own name ranks
// above matching only through its city/district.
function scoreRow(row, qTokens, q) {
  if (row.areaNorm === q) return 0;
  if (row.areaNorm.startsWith(q)) return 1;
  const inArea = qTokens.every((t) => row.areaTokens.some((w) => w.startsWith(t)));
  if (inArea) return row.approximate ? 3 : 2;
  const inAll = qTokens.every((t) => row.allTokens.some((w) => w.startsWith(t)));
  if (inAll) return row.approximate ? 5 : 4;
  return null;
}

const toSuggestion = (row) => ({
  label: `${row.area}, ${row.district}, ${row.pincode}`,
  area: row.area,
  pincode: row.pincode,
  city: row.city,
  district: row.district,
  ...(row.approximate ? { approximate: true } : {}),
});

/**
 * Locality / pincode suggestions for what the customer has typed so far, so
 * they can pick "Karol Bagh, Central Delhi, 110005" without knowing the
 * pincode. Returns at most `limit` rows, never more than one per (area,
 * pincode). Rows marked `approximate` use the nearest serviceable pincode
 * for a place that has no post office of its own.
 */
export function searchLocations(query, limit = 8) {
  const raw = String(query || "").trim();
  if (raw.length < 2) return [];

  if (/^\d+$/.test(raw)) {
    return LOCATION_INDEX.filter((row, index, all) => !row.approximate && row.pincode.startsWith(raw) && all.findIndex((other) => other.pincode === row.pincode) === index)
      .slice(0, limit)
      .map(toSuggestion);
  }

  const q = normSearch(raw);
  if (!q) return [];
  const qTokens = q.split(" ");
  const scored = [];
  for (const row of LOCATION_INDEX) {
    const score = scoreRow(row, qTokens, q);
    if (score !== null) scored.push({ row, score });
  }
  const synthetic = sectorRow(q);
  if (synthetic && !scored.some(({ row }) => row.areaNorm === synthetic.areaNorm)) scored.push({ row: synthetic, score: 1.5 });

  scored.sort((a, b) => a.score - b.score || a.row.area.localeCompare(b.row.area));
  const seen = new Set();
  const out = [];
  for (const { row } of scored) {
    const key = `${row.pincode}|${row.areaTokens.filter((t) => t !== "noida" && t !== "greater").sort().join(" ")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(toSuggestion(row));
    if (out.length >= limit) break;
  }
  return out;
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
