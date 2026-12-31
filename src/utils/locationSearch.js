import { lookupPincode, searchLocations } from "./serviceability.js";

/**
 * Location typeahead with a geocoder fallback.
 *
 * searchLocations() only knows post-office names and the curated localities.
 * A society, hotel or homestay ("Aamrapali Homestay") is in neither, so when
 * the local search comes up short the query goes to OpenStreetMap Nominatim,
 * limited to the NCR box. Its postcode is then checked against the platform's
 * serviceable pincodes: a hit becomes a normal suggestion carrying that
 * pincode (so the serviceability check works on it), a postcode outside the
 * service region is dropped.
 *
 * Nominatim's usage policy: identify the app, at most ~1 request/second.
 * Typeahead is debounced on the client, only short results fall through to
 * here, and answers are cached, so volume stays low. Set
 * DISABLE_EXTERNAL_GEOCODE=true to switch the fallback off.
 */
const MIN_LOCAL_RESULTS = 3;
const MIN_QUERY_CHARS = 4;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 500;
const TIMEOUT_MS = 2500;
// left,top,right,bottom around Delhi NCR (Gurugram to Ghaziabad, Faridabad to Greater Noida).
const NCR_VIEWBOX = "76.8,29.1,77.8,28.1";

const cache = new Map();

async function geocodeNcr(query) {
  const key = query.toLowerCase();
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.rows;

  const url =
    "https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=in&limit=6" +
    `&viewbox=${NCR_VIEWBOX}&bounded=1&q=${encodeURIComponent(query)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let rows = [];
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": "eventory-location-search/1.0" },
    });
    if (res.ok) {
      const data = await res.json();
      for (const item of data) {
        const pincode = String(item.address?.postcode || "").replace(/\s+/g, "");
        const info = lookupPincode(pincode);
        if (!info) continue;
        const name = item.name || String(item.display_name || "").split(",")[0].trim();
        if (!name) continue;
        const district = info.state === "DELHI" && !info.district.includes("DELHI") ? `${info.district} DELHI` : info.district;
        rows.push({
          label: `${name}, ${district}, ${info.pincode}`,
          area: name,
          pincode: info.pincode,
          city: info.city,
          district,
          approximate: true,
        });
      }
    }
  } catch {
    // Timeouts and network errors just mean no extra suggestions.
    return [];
  } finally {
    clearTimeout(timer);
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { rows, expires: Date.now() + CACHE_TTL_MS });
  return rows;
}

export async function suggestLocationsWithFallback(query, limit = 8) {
  const local = searchLocations(query, limit);
  const q = String(query || "").trim();
  if (
    local.length >= MIN_LOCAL_RESULTS ||
    q.length < MIN_QUERY_CHARS ||
    /^\d+$/.test(q) ||
    process.env.DISABLE_EXTERNAL_GEOCODE === "true"
  ) {
    return local;
  }
  const external = await geocodeNcr(q);
  const seen = new Set(local.map((r) => `${r.pincode}|${r.area.toLowerCase()}`));
  const extra = external.filter((r) => !seen.has(`${r.pincode}|${r.area.toLowerCase()}`));
  return [...local, ...extra].slice(0, limit);
}
