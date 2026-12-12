import Booking, { TERMINAL_STATUSES, eventEndOf, eventGroupFilter, isFullyPaid, istDayRange, slotOccupyingFilter } from "../models/Booking.js";
import { chaseFrom, finalBillItems, finalBillOpensAt, isFinalBillMilestone } from "../utils/finalBill.js";
import Payment from "../models/Payment.js";
import { whatsappConfig } from "../config/whatsapp.js";
import customerWhatsApp from "./customerWhatsAppEvents.js";
import { retryDueWhatsApp } from "./customerWhatsAppService.js";

/**
 * Time-based customer WhatsApp messages: payment reminders, the day-before
 * and event-day reminders, and resending retryable failures. These are jobs
 * of the existing notificationScheduler (one 5-minute in-process loop) —
 * not a second scheduler.
 *
 * Safe to repeat, restart and run on several instances: every message has
 * a dedupeKey with a unique index (WhatsAppNotification), so each instance
 * may find the same booking but only one row — one message — gets through.
 * Retries are claimed atomically.
 *
 * Dates are the event's IST calendar day (istDayRange), the convention for
 * every booking date in this codebase: bookings carry no timezone, and
 * Eventory serves India only. Reminders go out only inside
 * WHATSAPP_SCHEDULE_WINDOW_IST.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const IST_OFFSET_MS = 330 * 60 * 1000;

/** The IST hour (0–23) of [now]. */
export const istHour = (now) => new Date(now.getTime() + IST_OFFSET_MS).getUTCHours();

export const inSendWindow = (now, window) => {
  const hour = istHour(now);
  return hour >= window.start && hour < window.end;
};

/** Holds its date: Confirmed, or reopened for changes after confirming. */
export const holdsDate = (booking) =>
  booking?.status === "Confirmed" || (booking?.status === "InDiscussion" && Boolean(booking?.confirmedAt));

/**
 * Which event reminder, if any, [booking] is due at [now]:
 * "eventReminder" on the IST day before the event, "eventDay" on the event
 * day until the event ends, otherwise null. Cancelled, declined, completed
 * and never-confirmed bookings get none.
 */
export function eventReminderKind(booking, now) {
  if (!holdsDate(booking)) return null;
  const day = istDayRange(booking.eventDate);
  if (!day) return null;
  const t = now.getTime();
  if (t >= day.start.getTime() - DAY && t < day.start.getTime()) return "eventReminder";
  const end = eventEndOf(booking);
  if (t >= day.start.getTime() && end && t < end.getTime()) return "eventDay";
  return null;
}

/** Whether a booking can still owe a payment we'd remind about. */
export function paymentReminderEligible(booking) {
  if (!booking || TERMINAL_STATUSES.includes(booking.status)) return false;
  if (!booking.confirmedAt) return false; // the vendor hasn't committed yet
  if (booking.refund) return false; // cancellation/refund under way
  return !isFullyPaid(booking);
}

/**
 * Unpaid milestones falling due within [leadHours] of [now] (not overdue).
 * Instalments due on the event day and extra charges are left out: they're
 * the event's final bill, announced once for the whole event when it opens
 * (whatsappFinalBill).
 */
export function milestonesDueSoon(booking, now, leadHours) {
  const t = now.getTime();
  return (booking.paymentMilestones || []).filter((m) => {
    if (m.status === "Received" || !m.dueDate || !(m.amount > 0)) return false;
    if (isFinalBillMilestone(booking, m)) return false;
    const due = new Date(m.dueDate).getTime();
    return due > t && due - t <= leadHours * HOUR;
  });
}

// An instalment past its due date is chased once, within this long of it.
export const OVERDUE_WINDOW_MS = 3 * DAY;

/**
 * Unpaid milestones whose due date has arrived within the overdue window.
 * Final-bill instalments (event day, extra charges) are chased once per
 * event instead (whatsappFinalBillOverdue) — never during the event, and
 * never minutes after the customer approved a charge.
 */
export function milestonesOverdue(booking, now) {
  const t = now.getTime();
  return (booking.paymentMilestones || []).filter((m) => {
    if (m.status === "Received" || !m.dueDate || !(m.amount > 0)) return false;
    if (isFinalBillMilestone(booking, m)) return false;
    const due = new Date(m.dueDate).getTime();
    return due <= t && t - due < OVERDUE_WINDOW_MS;
  });
}

// Final bill: how far back to look for an event (its overdue chase lasts
// OVERDUE_WINDOW_MS from the day after), and what the rule reads.
const FINAL_BILL_LOOKBACK_MS = 6 * DAY;
const FINAL_BILL_OVERDUE_GAP_MS = 12 * HOUR;
const FINAL_BILL_FIELDS =
  "bookingId vendorId customerId status confirmedAt eventType eventGroupId packageSnapshot eventDate startTime endTime " +
  "paymentMilestones totalAmount totalReceived refund setupCompletedAt teardownCompletedAt";

/** One event's group key, for the once-per-event dedupe. */
export const eventKeyOf = (booking) =>
  booking.eventGroupId
    ? `g:${booking.eventGroupId}`
    : `d:${booking.customerId}:${booking.eventType ?? "Event"}:${istDayRange(booking.eventDate)?.key ?? booking.bookingId}`;

/**
 * The final bill of one event at [now], or null when there's nothing to
 * send: { key, bookings (with something unpaid), amount, dueDate, opensAt,
 * chaseFrom }.
 */
export function finalBillOf(group, now) {
  const { opensAt, end } = finalBillOpensAt(group);
  if (!opensAt || now < opensAt) return null;
  const items = finalBillItems(group);
  if (!items.length) return null;
  const amount = Math.round(items.reduce((sum, i) => sum + i.milestone.amount * 100, 0)) / 100;
  if (amount <= 0) return null;
  const bookings = [...new Map(items.map((i) => [i.booking.bookingId, i.booking])).values()];
  const chase = Math.max(...items.map((i) => chaseFrom(i.booking, i.milestone)?.getTime() ?? 0));
  return { key: eventKeyOf(group[0]), bookings, amount, dueDate: end, opensAt, chaseFrom: new Date(chase) };
}

const CUSTOMER_FIELDS =
  "bookingId vendorId customerId status confirmedAt eventType packageSnapshot eventDate startTime endTime eventTiming " +
  "paymentMilestones totalAmount totalReceived refund";

export const mongoFinders = {
  paymentReminderCandidates: (now, leadHours) =>
    Booking.find({
      status: { $nin: TERMINAL_STATUSES },
      customerId: { $ne: null },
      confirmedAt: { $ne: null },
      refund: null,
      paymentMilestones: {
        $elemMatch: { status: { $ne: "Received" }, dueDate: { $gt: now, $lte: new Date(now.getTime() + leadHours * HOUR) } },
      },
    })
      .select(CUSTOMER_FIELDS)
      .lean(),
  paymentOverdueCandidates: (now) =>
    Booking.find({
      status: { $nin: TERMINAL_STATUSES },
      customerId: { $ne: null },
      confirmedAt: { $ne: null },
      refund: null,
      paymentMilestones: {
        $elemMatch: { status: { $ne: "Received" }, dueDate: { $lte: now, $gt: new Date(now.getTime() - OVERDUE_WINDOW_MS) } },
      },
    })
      .select(CUSTOMER_FIELDS)
      .lean(),
  // Bookings whose event ended in the last few days with something unpaid:
  // the starting points for the final-bill messages, grouped by event.
  finalBillCandidates: (now) =>
    Booking.find({
      status: "Confirmed",
      customerId: { $ne: null },
      confirmedAt: { $ne: null },
      refund: null,
      eventDate: { $gte: new Date(now.getTime() - FINAL_BILL_LOOKBACK_MS), $lte: now },
      paymentMilestones: { $elemMatch: { status: { $ne: "Received" }, amount: { $gt: 0 } } },
    })
      .select(FINAL_BILL_FIELDS)
      .lean(),
  /** Every booking of `booking`'s event (same customer). */
  eventGroup: (booking) => Booking.find(eventGroupFilter(booking)).select(FINAL_BILL_FIELDS).lean(),
  eventReminderCandidates: (now) =>
    Booking.find({
      ...slotOccupyingFilter(),
      customerId: { $ne: null },
      // Wide enough for "tomorrow" and an overnight "today" in IST.
      eventDate: { $gte: new Date(now.getTime() - 2 * DAY), $lte: new Date(now.getTime() + 3 * DAY) },
    })
      .select(CUSTOMER_FIELDS)
      .lean(),
  // A PAID payment the booking hasn't been credited with yet still counts.
  milestonePaid: (booking, milestone) =>
    Payment.exists({ bookingId: booking._id, milestoneId: String(milestone._id), status: "PAID" }),
};

export function createCustomerWhatsAppJobs({
  events = customerWhatsApp,
  finders = mongoFinders,
  retryDue = retryDueWhatsApp,
  getConfig = whatsappConfig,
} = {}) {
  const sentCount = (results) => results.filter((r) => r?.status === "submitted" || r?.status === "dry_run").length;

  async function whatsappPaymentReminders(now) {
    const config = getConfig();
    if (!config.enabled || !inSendWindow(now, config.scheduleWindowIst)) return 0;
    const bookings = await finders.paymentReminderCandidates(now, config.paymentReminderLeadHours);
    const results = [];
    for (const booking of bookings) {
      if (!paymentReminderEligible(booking)) continue;
      for (const milestone of milestonesDueSoon(booking, now, config.paymentReminderLeadHours)) {
        if (await finders.milestonePaid(booking, milestone)) continue;
        results.push(await events.paymentReminder(booking, milestone));
      }
    }
    return sentCount(results);
  }

  async function whatsappPaymentOverdue(now) {
    const config = getConfig();
    if (!config.enabled || !inSendWindow(now, config.scheduleWindowIst)) return 0;
    const bookings = await finders.paymentOverdueCandidates(now);
    const results = [];
    for (const booking of bookings) {
      if (!paymentReminderEligible(booking)) continue;
      for (const milestone of milestonesOverdue(booking, now)) {
        if (await finders.milestonePaid(booking, milestone)) continue;
        const expiresAt = new Date(new Date(milestone.dueDate).getTime() + OVERDUE_WINDOW_MS);
        results.push(await events.paymentOverdue(booking, milestone, expiresAt));
      }
    }
    return sentCount(results);
  }

  /** Each event with an unpaid final bill at [now], once per event per pass. */
  async function finalBills(now) {
    const candidates = await finders.finalBillCandidates(now);
    const seen = new Set();
    const bills = [];
    for (const booking of candidates) {
      const key = eventKeyOf(booking);
      if (seen.has(key)) continue;
      seen.add(key);
      const group = await finders.eventGroup(booking);
      const bill = finalBillOf(group.length ? group : [booking], now);
      if (bill && bill.bookings.some(paymentReminderEligible)) bills.push(bill);
    }
    return bills;
  }

  // The final bill opened: one message for the whole event.
  async function whatsappFinalBill(now) {
    const config = getConfig();
    if (!config.enabled || !inSendWindow(now, config.scheduleWindowIst)) return 0;
    const results = [];
    for (const bill of await finalBills(now)) {
      if (now >= new Date(bill.chaseFrom.getTime() + OVERDUE_WINDOW_MS)) continue; // stale
      results.push(await events.finalBillReady(bill));
    }
    return sentCount(results);
  }

  // Still unpaid from the day after the event: chased once.
  async function whatsappFinalBillOverdue(now) {
    const config = getConfig();
    if (!config.enabled || !inSendWindow(now, config.scheduleWindowIst)) return 0;
    const results = [];
    for (const bill of await finalBills(now)) {
      // Never in the same morning as "your final bill is ready".
      const from = Math.max(bill.chaseFrom.getTime(), bill.opensAt.getTime() + FINAL_BILL_OVERDUE_GAP_MS);
      if (now.getTime() < from || now.getTime() - from >= OVERDUE_WINDOW_MS) continue;
      results.push(await events.finalBillOverdue(bill, new Date(from + OVERDUE_WINDOW_MS)));
    }
    return sentCount(results);
  }

  async function whatsappEventReminders(now) {
    const config = getConfig();
    if (!config.enabled || !inSendWindow(now, config.scheduleWindowIst)) return 0;
    const bookings = await finders.eventReminderCandidates(now);
    const results = [];
    for (const booking of bookings) {
      const kind = eventReminderKind(booking, now);
      if (kind === "eventReminder") results.push(await events.eventReminder(booking));
      else if (kind === "eventDay") results.push(await events.eventDayReminder(booking));
    }
    return sentCount(results);
  }

  async function whatsappRetries() {
    return retryDue();
  }

  return { whatsappPaymentReminders, whatsappPaymentOverdue, whatsappFinalBill, whatsappFinalBillOverdue, whatsappEventReminders, whatsappRetries };
}

export const customerWhatsAppJobs = createCustomerWhatsAppJobs();

export default customerWhatsAppJobs;
