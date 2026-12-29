import Booking, { eventEndOf, eventStartOf } from "../models/Booking.js";
import VendorNotification, { NOTIFICATION_RETENTION_MS } from "../models/VendorNotification.js";
import {
  contextFromDeal,
  dateLabel,
  notifyVendor,
  resolveVendorActions,
  timeLabel,
} from "./vendorNotificationService.js";
import { customerWhatsAppJobs } from "./customerWhatsAppScheduler.js";
import { autoCompleteCheck, chaseFrom } from "../utils/finalBill.js";
import Payment from "../models/Payment.js";

/**
 * Time-based vendor reminders: nothing happens at the moment they are due,
 * so a timer has to notice. Runs in-process every few minutes (the API is a
 * single pm2 process per environment — see .github/workflows/deploy.yml).
 *
 * Every pass is safe to repeat and to run from more than one process:
 *  - each reminder carries a dedupeKey that includes its deadline, and the
 *    inbox's unique (vendorId, dedupeKey) index lets only one row through —
 *    a restart or a second instance never sends it twice, while a moved
 *    deadline gets a fresh reminder;
 *  - each job also lists what is still outstanding, and clears "needs
 *    action" on reminders whose task got done, cancelled or expired, so the
 *    inbox never asks for something that no longer applies.
 *
 * Set NOTIFICATION_SCHEDULER=off to disable (e.g. a laptop pointed at the
 * shared dev database).
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTERVAL_MS = 5 * MINUTE;
const FIRST_RUN_DELAY_MS = 30 * 1000;

// How long before the deadline / event the reminder goes out.
const RESPONSE_CLOSING_LEAD = 2 * HOUR;
const SETUP_DUE_LEAD = 2 * HOUR;
const SETUP_OVERDUE_AFTER = 30 * MINUTE;
const REQUEST_PENDING_AFTER = 15 * MINUTE;
// Overdue payments: on the first pass after the due date, then every
// PAYMENT_REMINDER_EVERY, at most PAYMENT_REMINDER_MAX times per milestone.
const PAYMENT_REMINDER_EVERY = 3 * DAY;
const PAYMENT_REMINDER_MAX = 3;

const ACK_PENDING_STATUSES = ["NewBooking", "Viewed"];
const DEAD_STATUSES = ["Declined", "Cancelled"];

// Past this age the sent row may already be deleted, so its dedupeKey no
// longer proves the reminder went out.
const pastRetention = (since, now) => now - since >= NOTIFICATION_RETENTION_MS;

/**
 * Sends one reminder unless it already went out. A newer reminder of the
 * same type about the same booking supersedes the older one's action, so the
 * inbox shows one thing to do per booking.
 */
async function remind(type, booking, extra) {
  const vendorId = String(booking.vendorId);
  if (await VendorNotification.exists({ vendorId, dedupeKey: extra.dedupeKey })) return false;
  await resolveVendorActions(vendorId, booking.bookingId, [type]);
  return Boolean(await notifyVendor(type, { ...contextFromDeal(booking), ...extra }));
}

/** Clears open rows of [type] about bookings no longer in [openBookingIds]. */
async function clearResolved(type, openBookingIds) {
  await VendorNotification.updateMany(
    { type, needsAction: true, "target.id": { $nin: [...openBookingIds] } },
    { $set: { needsAction: false, actionResolvedAt: new Date() } }
  );
}

const BOOKING_FIELDS =
  "bookingId vendorId status customer eventType packageSnapshot location venueName eventDate startTime endTime " +
  "respondByAt confirmedAt setupCompletedAt paymentMilestones dayRequests";

// ── #11 Response window closing ──────────────────────────────────────────
async function responseClosing(now) {
  const awaiting = await Booking.find({
    status: { $in: ACK_PENDING_STATUSES },
    respondByAt: { $gt: now },
  })
    .select(BOOKING_FIELDS)
    .lean();

  let sent = 0;
  for (const booking of awaiting) {
    if (booking.respondByAt - now > RESPONSE_CLOSING_LEAD) continue;
    const sentNow = await remind("booking.responseClosing", booking, {
      dedupeKey: `booking.responseClosing:${booking.bookingId}:${booking.respondByAt.getTime()}`,
    });
    if (sentNow) sent++;
  }
  await clearResolved("booking.responseClosing", awaiting.map((b) => b.bookingId));
  return sent;
}

// ── #19 Payment overdue ──────────────────────────────────────────────────
// An event-day instalment or extra charge is collected with the final bill,
// so it isn't overdue until the day after the event (utils/finalBill.js).
const overdueMilestones = (booking, now) =>
  (booking.paymentMilestones || []).filter((m) => {
    if (m.status === "Received" || !m.dueDate) return false;
    const from = chaseFrom(booking, m);
    return from && from < now;
  });

async function paymentsOverdue(now) {
  const bookings = await Booking.find({
    status: { $nin: DEAD_STATUSES },
    confirmedAt: { $ne: null },
    paymentMilestones: { $elemMatch: { status: { $ne: "Received" }, dueDate: { $lt: now } } },
  })
    .select(BOOKING_FIELDS)
    .lean();

  let sent = 0;
  for (const booking of bookings) {
    for (const milestone of overdueMilestones(booking, now)) {
      if (pastRetention(chaseFrom(booking, milestone), now)) continue;
      const round = Math.min(
        Math.floor((now - chaseFrom(booking, milestone)) / PAYMENT_REMINDER_EVERY),
        PAYMENT_REMINDER_MAX - 1
      );
      const sentNow = await remind("payments.overdue", booking, {
        milestoneTitle: milestone.title,
        amount: milestone.amount,
        dueLabel: dateLabel(milestone.dueDate),
        dedupeKey: `payments.overdue:${booking.bookingId}:${milestone._id}:${milestone.dueDate.getTime()}:${round}`,
      });
      if (sentNow) sent++;
    }
  }
  await clearResolved("payments.overdue", bookings.map((b) => b.bookingId));
  return sent;
}

// ── #23 Setup due soon, #24 Setup overdue ────────────────────────────────
async function setupReminders(now) {
  // Wide enough to catch any slot on today's or tomorrow's IST day.
  const bookings = await Booking.find({
    status: "Confirmed",
    setupCompletedAt: null,
    startTime: { $nin: [null, ""] },
    eventDate: { $gte: new Date(now.getTime() - 2 * DAY), $lte: new Date(now.getTime() + 2 * DAY) },
  })
    .select(BOOKING_FIELDS)
    .lean();

  let sent = 0;
  const dueSoonOpen = [];
  const overdueOpen = [];
  for (const booking of bookings) {
    const start = eventStartOf(booking);
    const end = eventEndOf(booking);
    if (!start || !end || now >= end) continue;
    const ctx = { startLabel: timeLabel(start) };
    const key = `${booking.bookingId}:${start.getTime()}`;

    if (now - start >= SETUP_OVERDUE_AFTER) {
      overdueOpen.push(booking.bookingId);
      await resolveVendorActions(booking.vendorId, booking.bookingId, ["eventDay.setupDueSoon"]);
      if (await remind("eventDay.setupOverdue", booking, { ...ctx, dedupeKey: `eventDay.setupOverdue:${key}` })) sent++;
    } else if (start - now <= SETUP_DUE_LEAD) {
      dueSoonOpen.push(booking.bookingId);
      if (await remind("eventDay.setupDueSoon", booking, { ...ctx, dedupeKey: `eventDay.setupDueSoon:${key}` })) sent++;
    }
  }
  await clearResolved("eventDay.setupDueSoon", dueSoonOpen);
  await clearResolved("eventDay.setupOverdue", overdueOpen);
  return sent;
}

// ── #25 Request still pending ────────────────────────────────────────────
async function requestsPending(now) {
  const cutoff = new Date(now.getTime() - REQUEST_PENDING_AFTER);
  const bookings = await Booking.find({
    status: "Confirmed",
    dayRequests: { $elemMatch: { status: "Pending" } },
  })
    .select(BOOKING_FIELDS)
    .lean();

  let sent = 0;
  const open = [];
  for (const booking of bookings) {
    const pending = (booking.dayRequests || []).filter((r) => r.status === "Pending");
    if (pending.length) open.push(booking.bookingId);
    for (const request of pending) {
      if (!request.addedAt || request.addedAt > cutoff || pastRetention(request.addedAt, now)) continue;
      const sentNow = await remind("eventDay.requestPending", booking, {
        requestText: request.text,
        dedupeKey: `eventDay.requestPending:${booking.bookingId}:${request._id}`,
      });
      if (sentNow) sent++;
    }
  }
  await clearResolved("eventDay.requestPending", open);
  return sent;
}

// ── Auto-complete (final bill, PM 2026-12-05) ──────────────────────────────
// A Confirmed booking whose event is over becomes Completed by itself once
// it's fully paid, its teardown is done and nothing is open — or 48 h after
// the event if the vendor never marked teardown (utils/finalBill.js). The
// vendor app's own "Complete" and the admin's still work as before.
// BOOKING_AUTO_COMPLETE=off turns this job off.
const AUTO_COMPLETE_LOOKBACK = 30 * DAY;

async function autoCompleteBookings(now) {
  if (String(process.env.BOOKING_AUTO_COMPLETE).toLowerCase() === "off") return 0;
  const candidates = await Booking.find({
    status: "Confirmed",
    eventDate: { $gte: new Date(now.getTime() - AUTO_COMPLETE_LOOKBACK), $lte: now },
  })
    .select("_id")
    .lean();

  let completed = 0;
  for (const { _id } of candidates) {
    // The full document: saving runs the lifecycle and vendor-stats hooks.
    const booking = await Booking.findById(_id);
    if (!booking) continue;
    const check = autoCompleteCheck(booking, now);
    if (check.blocked) continue;
    booking.status = "Completed";
    booking.completedAt = booking.completedAt || now;
    const stamp = now.toISOString().slice(0, 16).replace("T", " ");
    const line = `[Eventory ${stamp}] Completed automatically: fully paid and ${
      check.teardownFallback ? "48 hours after the event (teardown was never marked)" : "teardown done"
    }, nothing open.`;
    booking.notes = booking.notes ? `${booking.notes}\n${line}` : line;
    try {
      await booking.save();
    } catch (error) {
      // Changed meanwhile (a payment, a charge): the next pass decides again.
      console.warn(`[scheduler] auto-complete ${booking.bookingId} skipped:`, error.message);
      continue;
    }
    await resolveVendorActions(String(booking.vendorId), booking.bookingId);
    completed++;
  }
  return completed;
}

// ── Payment reconciliation ─────────────────────────────────────────────────
// A customer can pay at Cashfree and never come back to the return page, and
// the webhook can be missed or fail part-way. Without this sweep such a
// payment stayed PENDING (or PAID-but-unapplied) forever: the money was taken
// and the booking still showed the token unpaid. Every pass asks Cashfree
// about recent PENDING payments and re-applies PAID ones that never reached
// their booking (customerPaymentController.reconcilePayment — idempotent).
const PAYMENT_PENDING_MIN_AGE = 3 * MINUTE; // leave a live checkout alone
const PAYMENT_LOOKBACK = 7 * DAY;

async function reconcilePayments(now) {
  const { reconcilePayment } = await import("../controllers/customerPaymentController.js");
  const candidates = await Payment.find({
    $or: [
      { status: "PENDING", createdAt: { $gte: new Date(now.getTime() - PAYMENT_LOOKBACK), $lte: new Date(now.getTime() - PAYMENT_PENDING_MIN_AGE) } },
      {
        status: "PAID",
        bookingCreated: { $ne: true },
        applyOutcome: null,
        updatedAt: { $gte: new Date(now.getTime() - PAYMENT_LOOKBACK), $lte: new Date(now.getTime() - MINUTE) },
      },
    ],
  })
    .sort({ createdAt: 1 })
    .limit(100);

  let fixed = 0;
  for (const payment of candidates) {
    try {
      const outcome = await reconcilePayment(payment);
      if (outcome === "paid_applied" || outcome === "applied_retry") {
        fixed++;
        console.warn(`[scheduler] reconciled payment ${payment._id} (${payment.cfOrderId}): ${outcome}`);
      }
    } catch (error) {
      console.error(`[scheduler] reconciling payment ${payment._id} (${payment.cfOrderId}) failed:`, error.message);
    }
  }
  return fixed;
}

// Customer WhatsApp jobs ride the same loop (customerWhatsAppScheduler.js);
// each is a no-op while WHATSAPP_NOTIFICATIONS_ENABLED is off.
const JOBS = { responseClosing, paymentsOverdue, setupReminders, requestsPending, autoCompleteBookings, reconcilePayments, ...customerWhatsAppJobs };

let running = false;

/** One pass over every job. Exported for tests and manual runs. */
export async function runNotificationJobs(now = new Date()) {
  if (running) return null;
  running = true;
  const results = {};
  try {
    for (const [name, job] of Object.entries(JOBS)) {
      try {
        results[name] = await job(now);
      } catch (error) {
        results[name] = `failed: ${error.message}`;
        console.error(`[scheduler] ${name} failed:`, error);
      }
    }
    const sent = Object.values(results).filter((n) => typeof n === "number" && n > 0);
    if (sent.length) console.log("[scheduler] reminders sent:", results);
    return results;
  } finally {
    running = false;
  }
}

let timer = null;

/** Starts the reminder loop. Call once the database is connected. */
export function startNotificationScheduler() {
  if (String(process.env.NOTIFICATION_SCHEDULER).toLowerCase() === "off") {
    console.log("[scheduler] NOTIFICATION_SCHEDULER=off — reminders disabled");
    return;
  }
  if (timer) return;
  setTimeout(() => runNotificationJobs(), FIRST_RUN_DELAY_MS).unref();
  timer = setInterval(() => runNotificationJobs(), INTERVAL_MS);
  timer.unref();
}
