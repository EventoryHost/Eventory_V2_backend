import { eventEndOf, istDayRange, isFullyPaid, EXTRA_CHARGE_OPEN_STATUSES } from "../models/Booking.js";

/**
 * The event's final bill — the rules the customer's booking page uses too
 * (frontend utils/eventDay.ts paymentPlan / finalBillOpensAt). PM decisions
 * 2026-12-05:
 *
 * - The final bill is every unpaid instalment due on or after the event's
 *   first IST day, plus every approved extra charge, across the event's
 *   bookings — one payment.
 * - It OPENS when the whole event has ended and every vendor has finished
 *   their day-of steps (setup done; a next-day teardown doesn't count), or
 *   BILL_FALLBACK_MS after the event ends whatever the vendors tapped, so a
 *   vendor who never uses the app can't hold the payment up. Before that the
 *   customer isn't asked for it, and nobody calls it overdue.
 * - A booking COMPLETES on its own once fully paid, its teardown is done
 *   and nothing is open — or AUTO_COMPLETE_FALLBACK_MS after the event when
 *   the vendor never marked teardown.
 */

export const BILL_FALLBACK_MS = 2 * 60 * 60 * 1000;
export const AUTO_COMPLETE_FALLBACK_MS = 48 * 60 * 60 * 1000;

const ACTIVE = ["Confirmed", "Completed"];

/** Whether `milestone` is collected with the final bill rather than on its own date. */
export function isFinalBillMilestone(booking, milestone, firstDayStart = istDayRange(booking.eventDate)?.start) {
  if (milestone.extraChargeId) return true;
  if (!firstDayStart || !milestone.dueDate) return false;
  return new Date(milestone.dueDate).getTime() >= new Date(firstDayStart).getTime();
}

/** IST midnight of the group's first event day. */
const firstDayOf = (bookings) => {
  const starts = bookings.map((b) => istDayRange(b.eventDate)?.start?.getTime()).filter((t) => t != null);
  return starts.length ? new Date(Math.min(...starts)) : undefined;
};

/** A vendor's day-of steps are done: setup (or more) recorded, or the booking closed. */
const dayDone = (booking) =>
  booking.status === "Completed" || Boolean(booking.setupCompletedAt) || Boolean(booking.teardownCompletedAt);

/**
 * When the final bill of `bookings` (one event group) opens, and why:
 * { opensAt: Date|null, allDone: boolean, end: Date|null }. opensAt is the
 * event's end when every vendor is done, else the end + BILL_FALLBACK_MS.
 */
export function finalBillOpensAt(bookings) {
  const active = bookings.filter((b) => ACTIVE.includes(b.status));
  const ends = active.map((b) => eventEndOf(b)).filter(Boolean).map((d) => d.getTime());
  if (!ends.length) return { opensAt: null, allDone: false, end: null };
  const end = Math.max(...ends);
  const allDone = active.every(dayDone);
  return { opensAt: new Date(allDone ? end : end + BILL_FALLBACK_MS), allDone, end: new Date(end) };
}

/** Unpaid final-bill instalments of the group, with their booking. */
export function finalBillItems(bookings) {
  const first = firstDayOf(bookings.filter((b) => ACTIVE.includes(b.status)));
  return bookings
    .filter((b) => b.status === "Confirmed")
    .flatMap((b) =>
      (b.paymentMilestones || [])
        .filter((m) => m.status !== "Received" && m.amount > 0 && isFinalBillMilestone(b, m, first))
        .map((m) => ({ booking: b, milestone: m }))
    );
}

/**
 * When an unpaid instalment can first be chased as overdue: its due date,
 * or — for a final-bill instalment — the IST day after the event (the
 * bill can't be late while the event is still on or the bill isn't open).
 */
export function chaseFrom(booking, milestone) {
  if (!milestone.dueDate) return null;
  const due = new Date(milestone.dueDate);
  if (!isFinalBillMilestone(booking, milestone)) return due;
  const end = eventEndOf(booking);
  const after = end ? istDayRange(end) : null;
  const nextDay = after ? after.end : null;
  return nextDay && nextDay > due ? nextDay : due;
}

/**
 * Why `booking` can't be completed automatically at `now`, or null when it
 * can. `teardownFallback` true when completing only because the fallback
 * time passed.
 */
export function autoCompleteCheck(booking, now = new Date()) {
  if (booking.status !== "Confirmed") return { blocked: "not confirmed" };
  const end = eventEndOf(booking);
  if (!end || now < end) return { blocked: "event not over" };
  if (!isFullyPaid(booking)) return { blocked: "not fully paid" };
  if ((booking.extraCharges || []).some((c) => EXTRA_CHARGE_OPEN_STATUSES.includes(c.status))) return { blocked: "charge open" };
  const requests = [...(booking.changeRequests || []), ...(booking.customizeRequests || [])];
  if (requests.some((r) => r.status === "Pending")) return { blocked: "request pending" };
  if ((booking.dayRequests || []).some((r) => r.status === "Pending")) return { blocked: "day request pending" };
  if ((booking.issues || []).some((i) => i.status === "Open")) return { blocked: "issue open" };
  if (booking.teardownCompletedAt) return { blocked: null, teardownFallback: false };
  if (now.getTime() >= end.getTime() + AUTO_COMPLETE_FALLBACK_MS) return { blocked: null, teardownFallback: true };
  return { blocked: "teardown not done" };
}
