import Booking, { eventStartOf, slotOccupyingFilter } from "../models/Booking.js";
import { utcDayRange } from "./dateRange.js";
import { resolveVendorRefId } from "./resolveVendor.js";

/**
 * Availability is best-effort, built from three independent signals: the
 * vendor's own availabilityCalendar entries, the package's declared weekly
 * working days/time slots, and a live cross-check against actual
 * slot-occupying (i.e. vendor-ACCEPTED) Bookings for that vendor/date — see
 * SLOT_OCCUPYING_STATUSES in Booking.js for why a pending, not-yet-accepted
 * request deliberately does not count — none of these alone is
 * authoritative, so the result exposes each signal rather than collapsing
 * them into a single misleadingly-certain yes/no. Final availability is
 * still only confirmed at actual booking time (Phase 4).
 *
 * Originally built for the PDP (Phase 1 Step 8); extracted here so Cart's
 * add-to-cart/GET revalidation (Phase 3 Step 13) can reuse the exact same
 * logic instead of a second, potentially-drifting copy.
 *
 * `pkg` needs: step1_eventAndCrew.capacity, availabilityCalendar,
 * availabilitySettings, bookingCapacity, vendorId (ObjectId or populated
 * doc with ._id).
 */
export async function computeAvailability(pkg, { date, guests, time, timeSlot }) {
  const availability = {};

  // A slot that has already started can't be booked, however it got here: a
  // cart item or checkout line keeps the date/slot the customer picked days
  // ago, and nothing else below looks at the clock.
  if (date) {
    availability.slotStarted = slotHasStarted(date, timeSlot);
  }

  if (guests !== undefined) {
    const cap = pkg.step1_eventAndCrew?.capacity || {};
    availability.guests = guests;
    availability.withinCapacity =
      (cap.minGuests == null || guests >= cap.minGuests) && (cap.maxGuests == null || guests <= cap.maxGuests);
  }

  if (date) {
    const { start, end } = utcDayRange(date);

    availability.date = start.toISOString().slice(0, 10);

    const calendarEntry = (pkg.availabilityCalendar || []).find((e) => {
      const d = new Date(e.date);
      return d >= start && d < end;
    });
    availability.calendarStatus = calendarEntry?.status || "Unknown"; // Unknown = vendor hasn't marked this day either way

    const weeklyAvailability = pkg.availabilitySettings?.weeklyAvailability || [];
    const weekday = start.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
    availability.matchesWeeklyAvailability = weeklyAvailability.length ? weeklyAvailability.includes(weekday) : null;

    const dailyCapacity = pkg.bookingCapacity?.dailyCapacity ?? null;

    // Package.vendorId is stored in both shapes across real data (the
    // public "VEN..." id for most, a Mongo _id for older rows), so it is
    // normalised here rather than trusting every call site to pre-resolve
    // it — this function is shared by the PDP and Cart's add/get/
    // revalidation paths.
    //
    // Resolved UNCONDITIONALLY as of 2026-09-24. It used to resolve only
    // when the value failed ObjectId casting, which inverted once
    // Booking.vendorId became the public id: a package still holding a
    // legacy ObjectId passed `isValid`, was used as-is, and then matched
    // none of that vendor's bookings — silently reporting the date as free.
    const vendorRefId = await resolveVendorRefId(pkg.vendorId?.id || pkg.vendorId?._id || pkg.vendorId);

    const activeBookingsOnDate = vendorRefId
      ? await Booking.countDocuments({
          vendorId: vendorRefId,
          eventDate: { $gte: start, $lt: end },
          ...slotOccupyingFilter(),
        })
      : 0;
    availability.activeBookingsOnDate = activeBookingsOnDate;
    availability.dailyCapacity = dailyCapacity;
    availability.capacityAvailable = dailyCapacity == null ? null : activeBookingsOnDate < dailyCapacity;

    // Slot-based booking (2026-09-21): a package is now booked per time slot,
    // so once the customer has picked one, capacity is "is THIS slot free",
    // not "is the whole day under dailyCapacity" — otherwise the first
    // booking of a day would block every other slot at cart/checkout.
    const slotRange = parseSlotValue(timeSlot);
    if (slotRange && vendorRefId) {
      const sameDay = await Booking.find({
        vendorId: vendorRefId,
        eventDate: { $gte: start, $lt: end },
        ...slotOccupyingFilter(),
      })
        .select("startTime endTime")
        .lean();
      const overlapping = sameDay.filter((b) => {
        const booked = parseSlotRange(b.startTime, b.endTime);
        return booked != null && booked.s < slotRange.e && booked.e > slotRange.s;
      }).length;
      availability.timeSlot = timeSlot;
      availability.capacityAvailable = overlapping < (pkg.bookingCapacity?.simultaneousBookings ?? 1);
    }
  }

  if (time) {
    availability.time = time;
    if (pkg.availabilitySettings?.workMode === "TIME_SLOTS") {
      availability.matchesDeclaredTimeSlot = (pkg.availabilitySettings.timeSlots || []).some((slot) =>
        timeWithinSlot(time, slot.startTime, slot.endTime)
      );
    } else {
      // FULL_DAY package (or workMode unset) — a specific time doesn't
      // restrict availability, so this isn't a meaningful yes/no here.
      availability.matchesDeclaredTimeSlot = null;
    }
  }

  // Collapse the individual signals into one overall flag ONLY when every
  // signal that was actually computed agrees — an explicit "false" from
  // any of them (over capacity, Blocked/Booked, wrong weekday, full on
  // bookings) means overall is false; if nothing came back false but some
  // signals are still null/Unknown, overall stays null rather than a false
  // "yes".
  const checks = [
    availability.slotStarted === undefined ? undefined : !availability.slotStarted,
    availability.withinCapacity,
    availability.calendarStatus ? availability.calendarStatus !== "Blocked" && availability.calendarStatus !== "Booked" : undefined,
    availability.matchesWeeklyAvailability,
    availability.capacityAvailable,
    availability.matchesDeclaredTimeSlot,
  ].filter((v) => v !== undefined);
  availability.overall = checks.length === 0 ? null : checks.every((v) => v === true) ? true : checks.some((v) => v === false) ? false : null;

  return availability;
}

/**
 * Whether the chosen slot has begun, in IST: the slot's start on the event
 * day, or — with no slot, or one that doesn't parse — the end of that day.
 * `date` is the date-only value stored on cart items and checkout lines.
 */
export function slotHasStarted(date, timeSlot, now = new Date()) {
  if (!date) return false;
  const m = String(timeSlot || "").match(/^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/);
  const start = m
    ? eventStartOf({ eventDate: date, startTime: m[1] })
    : new Date(eventStartOf({ eventDate: date }).getTime() + MINUTES_IN_DAY * 60 * 1000);
  return new Date(now).getTime() >= start.getTime();
}

// "HH:MM - HH:MM" (the slots endpoint's `value`) -> minutes, or null.
export function parseSlotValue(str) {
  const m = String(str || "").match(/^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/);
  return m ? parseSlotRange(m[1], m[2]) : null;
}

const MINUTES_IN_DAY = 24 * 60;

/**
 * A slot's [s, e) in minutes from the start of its day, or null when either
 * end is unparseable. An end at or before the start runs past midnight —
 * the same rule as Booking.js's eventEndOf — so "9:00 PM - 12:00 AM" is
 * [1260, 1440), not [1260, 0). Without this a slot ending at midnight never
 * overlapped anything: it always showed as free, and bookings in it never
 * blocked a later customer.
 */
export function parseSlotRange(startTime, endTime) {
  const s = parseTimeToMinutes(startTime);
  const e = parseTimeToMinutes(endTime);
  if (s == null || e == null) return null;
  return { s, e: e <= s ? e + MINUTES_IN_DAY : e };
}

/**
 * Server-side check that a submitted timeSlot is one of the slots offered
 * for that package/date and still free. Used by add/update cart item.
 */
export async function validateTimeSlotSelection(pkg, date, timeSlot) {
  const offered = await computeSlotsForDate(pkg, date);
  if (!offered.dayAvailable) return { ok: false, message: "This date is not available for booking (" + offered.reason + ")" };
  const norm = (v) => { const r = parseSlotValue(v); return r ? r.s + "-" + r.e : String(v); };
  const match = offered.slots.find((sl) => norm(sl.value) === norm(timeSlot));
  if (!match) return { ok: false, message: "Selected time slot is not offered for this package on that date" };
  if (match.started) return { ok: false, message: "Selected time slot has already started — pick a later slot or date" };
  if (!match.available) return { ok: false, message: "Selected time slot is already booked" };
  return { ok: true };
}

function timeWithinSlot(requestedTime, startTime, endTime) {
  const t = parseTimeToMinutes(requestedTime);
  const slot = parseSlotRange(startTime, endTime);
  if (t == null || slot == null) return false;
  // A slot past midnight also covers the early hours of the next day.
  const within = (m) => m >= slot.s && m <= slot.e;
  return within(t) || within(t + MINUTES_IN_DAY);
}

// Handles both "HH:MM" 24h (what the customer sends) and "h:mm AM/PM" (how
// vendors' timeSlots are stored per the Package.js field comment).
function parseTimeToMinutes(str) {
  if (typeof str !== "string") return null;
  const ampm = str.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (ampm) {
    let h = parseInt(ampm[1], 10) % 12;
    if (ampm[3].toUpperCase() === "PM") h += 12;
    return h * 60 + parseInt(ampm[2], 10);
  }
  const h24 = str.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (h24) return parseInt(h24[1], 10) * 60 + parseInt(h24[2], 10);
  return null;
}

// Eventory's default slotting for packages whose vendor did not declare
// time slots — in practice FULL_DAY packages saved before the vendor app
// dropped full-day availability (2026-10-08). Changed 2026-10-13 to mirror
// the app's own slot grid (booking_availability_models.dart DaySlots, with
// kDaySlotHours = 3 and kDefaultDayStart = 6 AM): back-to-back 3h slots
// from 6 AM, each ending by midnight — 6-9, 9-12, 12-3, 3-6, 6-9 and
// 9 PM-12 AM. It replaced the 2026-09-21 price tiers (3h/4h/5h over
// 6 AM-9 PM), which no vendor-saved package could ever match.
const AUTO_SLOT_HOURS = 3;
const DAY_START_MIN = 6 * 60;

export function buildAutoSlots() {
  const len = AUTO_SLOT_HOURS * 60;
  const slots = [];
  for (let s = DAY_START_MIN; s + len <= MINUTES_IN_DAY; s += len) {
    slots.push({ s, e: s + len });
  }
  return { lengthHours: AUTO_SLOT_HOURS, slots };
}

// Both formatters wrap past midnight, so a slot ending at 1440 still reads
// "12:00 AM" / "00:00" — the "HH:MM" form is what customers send back and
// what bookings store.
function minutesToLabel(mins) {
  const h24 = Math.floor((mins % MINUTES_IN_DAY) / 60);
  const m = String(mins % 60).padStart(2, "0");
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m} ${h24 < 12 ? "AM" : "PM"}`;
}

function minutesToHHMM(mins) {
  const h = String(Math.floor((mins % MINUTES_IN_DAY) / 60)).padStart(2, "0");
  const m = String(mins % 60).padStart(2, "0");
  return `${h}:${m}`;
}

/**
 * Bookable slots for ONE date — backs GET /customer/packages/:packageId/slots
 * (the PDP's "Event timing" picker, added 2026-09-19).
 *
 * What the vendor side actually stores (Step2Availability.tsx ->
 * Package.availabilitySettings): package-LEVEL working days
 * (weeklyAvailability), an optional custom date window, a workMode
 * (FULL_DAY | TIME_SLOTS), and — for TIME_SLOTS — one list of
 * {startTime,endTime} that applies to EVERY working day. There is no
 * per-date slot list; the per-date part is availabilityCalendar
 * (Available/Blocked/Booked) plus live Bookings. So "the slots for the
 * selected date" = the package's slot list, minus whatever that date's
 * calendar/weekday/bookings rule out.
 *
 * Per-slot booked detection needs Booking.startTime/endTime; bookings
 * without them (all pre-2026-09-19 customer bookings — creation never set
 * them) cannot be attributed to a slot, so they are not held against any
 * individual slot here.
 */
export async function computeSlotsForDate(pkg, date) {
  const { start } = utcDayRange(date);
  const end = utcDayRange(date).end;
  const settings = pkg.availabilitySettings || {};
  const workMode = settings.workMode || "FULL_DAY";
  const result = { date: start.toISOString().slice(0, 10), workMode, dayAvailable: true, reason: null, slots: [] };

  if (slotHasStarted(date, null)) {
    return { ...result, dayAvailable: false, reason: "DATE_PASSED" };
  }

  const calendarEntry = (pkg.availabilityCalendar || []).find((e) => {
    const d = new Date(e.date);
    return d >= start && d < end;
  });
  if (calendarEntry?.status === "Blocked" || calendarEntry?.status === "Booked") {
    return { ...result, dayAvailable: false, reason: calendarEntry.status === "Blocked" ? "BLOCKED_BY_VENDOR" : "FULLY_BOOKED" };
  }

  const weekly = settings.weeklyAvailability || [];
  const weekday = start.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  if (weekly.length && !weekly.includes(weekday)) {
    return { ...result, dayAvailable: false, reason: "NOT_A_WORKING_DAY" };
  }

  const range = settings.customDateRange;
  if (settings.repeatType === "CUSTOM" && range?.startDate && range?.endDate) {
    if (start < utcDayRange(range.startDate).start || start > utcDayRange(range.endDate).start) {
      return { ...result, dayAvailable: false, reason: "OUTSIDE_AVAILABLE_RANGE" };
    }
  }

  // Normalised unconditionally — see the sibling call's comment above.
  const vendorRefId = await resolveVendorRefId(pkg.vendorId?.id || pkg.vendorId?._id || pkg.vendorId);
  const bookings = vendorRefId
    ? await Booking.find({
        vendorId: vendorRefId,
        eventDate: { $gte: start, $lt: end },
        ...slotOccupyingFilter(),
      })
        .select("startTime endTime")
        .lean()
    : [];

  const simultaneous = pkg.bookingCapacity?.simultaneousBookings ?? 1;
  const booked = bookings
    .map((b) => parseSlotRange(b.startTime, b.endTime))
    .filter(Boolean);

  // Vendor-declared slots win. When the vendor left the package on FULL_DAY
  // (or TIME_SLOTS with no usable slots), the package is available all day,
  // so Eventory offers every slot of the app's 3h grid — see buildAutoSlots.
  let raw = [];
  if (workMode === "TIME_SLOTS") {
    raw = (settings.timeSlots || [])
      .map((slot) => {
        const range = parseSlotRange(slot.startTime, slot.endTime);
        return range && { ...range, startTime: slot.startTime, endTime: slot.endTime };
      })
      .filter(Boolean);
    result.slotSource = "VENDOR";
  }
  if (raw.length === 0) {
    const auto = buildAutoSlots();
    raw = auto.slots;
    result.slotSource = "AUTO";
    result.slotLengthHours = auto.lengthHours;
  }

  result.slots = raw
    .map((slot) => {
      const startTime = slot.startTime || minutesToLabel(slot.s);
      const endTime = slot.endTime || minutesToLabel(slot.e);
      const overlapping = booked.filter((b) => b.s < slot.e && b.e > slot.s).length;
      const value = `${minutesToHHMM(slot.s)} - ${minutesToHHMM(slot.e)}`;
      const started = slotHasStarted(date, value);
      return {
        startTime,
        endTime,
        label: `${startTime} - ${endTime}`,
        value,
        available: !started && overlapping < simultaneous,
        started,
        sortKey: slot.s,
      };
    })
    .sort((a, b) => a.sortKey - b.sortKey)
    .map(({ sortKey, ...rest }) => rest);

  if (result.slots.length && result.slots.every((sl) => !sl.available)) {
    result.dayAvailable = false;
    result.reason = result.slots.every((sl) => sl.started) ? "ALL_SLOTS_PASSED" : "ALL_SLOTS_BOOKED";
  }
  return result;
}

export default computeAvailability;
