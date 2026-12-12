/**
 * Event types are free text on both bookings and packages, so one event shows
 * up under several spellings ("Birthday" / "Birthday Parties", "Wedding" /
 * "Wedding Ceremonies", "Baby Shower" / "Baby shower"). This key folds them.
 */
export function eventTypeKey(value) {
  return String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
    .replace(/(?<=\S) (party|parties|celebrations?|ceremony|ceremonies)$/, "")
    .replace(/(?<=wedding|shower)s$/, "");
}

/**
 * Picks up to `limit` package ids: `perType` for the most-booked event type,
 * then `perType` for the second, and so on. Event types nobody has booked yet
 * follow, ordered by how many packages support them; newest packages fill any
 * remaining places. A package is never picked twice, and variants of one
 * package (same packageGroupId) get a single card between them.
 *
 * @param bookings rows of { packageId, eventType, count }
 * @param packages Live packages as { _id, packageGroupId, createdAt, step1_eventAndCrew.eventCategories }
 */
export function pickPackagesByEventType({ bookings, packages, limit, perType }) {
  const newestFirst = [...packages].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const supported = new Map(); // type key -> packages supporting it, newest first
  for (const pkg of newestFirst) {
    const keys = new Set((pkg.step1_eventAndCrew?.eventCategories ?? []).map(eventTypeKey).filter(Boolean));
    for (const key of keys) {
      if (!supported.has(key)) supported.set(key, []);
      supported.get(key).push(pkg);
    }
  }

  const typeCount = new Map(); // type key -> bookings
  const packageTypeCount = new Map(); // "packageId|type key" -> bookings
  const packageCount = new Map(); // packageId -> bookings
  for (const { packageId, eventType, count } of bookings) {
    const id = String(packageId);
    packageCount.set(id, (packageCount.get(id) ?? 0) + count);
    const key = eventTypeKey(eventType);
    if (!key) continue;
    typeCount.set(key, (typeCount.get(key) ?? 0) + count);
    packageTypeCount.set(`${id}|${key}`, (packageTypeCount.get(`${id}|${key}`) ?? 0) + count);
  }

  const orderedTypes = [...supported.keys()].sort(
    (a, b) =>
      (typeCount.get(b) ?? 0) - (typeCount.get(a) ?? 0) ||
      supported.get(b).length - supported.get(a).length ||
      a.localeCompare(b)
  );

  const picked = new Set(); // package ids
  const pickedGroups = new Set();
  const groupOf = (pkg) => String(pkg.packageGroupId || pkg._id);
  const pick = (pkg) => {
    if (picked.size >= limit || pickedGroups.has(groupOf(pkg))) return false;
    picked.add(String(pkg._id));
    pickedGroups.add(groupOf(pkg));
    return true;
  };
  for (const key of orderedTypes) {
    if (picked.size >= limit) break;
    // Most booked for this event type, then most booked overall; the sort is
    // stable, so ties stay newest first.
    const candidates = supported
      .get(key)
      .slice()
      .sort(
        (a, b) =>
          (packageTypeCount.get(`${b._id}|${key}`) ?? 0) - (packageTypeCount.get(`${a._id}|${key}`) ?? 0) ||
          (packageCount.get(String(b._id)) ?? 0) - (packageCount.get(String(a._id)) ?? 0)
      );
    let taken = 0;
    for (const pkg of candidates) {
      if (taken >= perType) break;
      if (pick(pkg)) taken += 1;
    }
  }

  newestFirst.forEach(pick);

  return [...picked];
}
