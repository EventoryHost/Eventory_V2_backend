/**
 * Booking.eventGroupId backfill (customer Booking Details redesign, 2026-12-03).
 *
 *   node migrate_booking_event_groups.mjs                          # dry run (default) — writes nothing
 *   node migrate_booking_event_groups.mjs --apply --confirm-db dev # write
 *   node migrate_booking_event_groups.mjs --db prod --apply --confirm-db prod
 *   node migrate_booking_event_groups.mjs --report out.json        # also write the full report
 *
 * --apply always requires --confirm-db naming the database actually
 * connected to, so a mistyped MONGO_URI can't write to the wrong database.
 * Connects with MONGO_URI from .env; --db overrides the database name.
 *
 * WHAT IT DOES
 * New checkout bookings get eventGroupId = their CheckoutSession's _id when
 * they are created (bookingCreationService.js). Older ones have none. The
 * link still exists on the checkout's Payment: Payment.checkoutSessionId +
 * Payment.createdBookingIds (every booking that payment's checkout created).
 * For each such payment, every listed booking whose eventGroupId is still
 * null gets eventGroupId = that checkoutSessionId.
 *
 * NEVER CHANGED — reported for manual review only:
 *   - a booking listed by payments of two different checkouts;
 *   - a booking whose customerId differs from the payment's customer;
 *   - a booking that already has a different eventGroupId;
 *   - listed bookings that no longer exist.
 * Bookings made outside checkout (vendor walk-ins, enquiries, admin) have no
 * such payment and are left null on purpose: the app groups them by
 * "same customer, same event type, same IST day" (Booking.eventGroupFilter).
 *
 * Idempotent — re-running after --apply is a no-op. Only eventGroupId is
 * written; nothing is deleted.
 */
import "dotenv/config";
import fs from "fs";
import mongoose from "mongoose";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const APPLY = flag("--apply");
const DB_NAME = option("--db");
const CONFIRM_DB = option("--confirm-db");
const REPORT_PATH = option("--report");

if (!process.env.MONGO_URI) {
  console.error("MONGO_URI is not set.");
  process.exit(1);
}

await mongoose.connect(process.env.MONGO_URI, DB_NAME ? { dbName: DB_NAME } : {});
const db = mongoose.connection.db;
const connected = db.databaseName;

if (APPLY && CONFIRM_DB !== connected) {
  console.error(`Refusing to write: connected to "${connected}", but --confirm-db is "${CONFIRM_DB ?? ""}".`);
  await mongoose.disconnect();
  process.exit(1);
}

const bookings = db.collection("bookings");
const payments = db.collection("customer_payments");

// booking _id (string) -> { group, customerId } from every checkout payment that created it.
const claims = new Map();
const conflicts = [];

const cursor = payments.find(
  { checkoutSessionId: { $ne: null }, "createdBookingIds.0": { $exists: true } },
  { projection: { checkoutSessionId: 1, customerId: 1, createdBookingIds: 1 } }
);
for await (const payment of cursor) {
  const group = String(payment.checkoutSessionId);
  for (const raw of payment.createdBookingIds) {
    const id = String(raw);
    const prior = claims.get(id);
    if (prior && prior.group !== group) {
      conflicts.push({ bookingId: id, reason: "listed by two checkouts", groups: [prior.group, group] });
      prior.conflict = true;
      continue;
    }
    if (!prior) claims.set(id, { group, customerId: String(payment.customerId) });
  }
}

const report = {
  database: connected,
  mode: APPLY ? "apply" : "dry-run",
  checkoutBookingsFound: claims.size,
  toUpdate: 0,
  alreadyGrouped: 0,
  updated: 0,
  review: conflicts,
};

const ops = [];
const ids = [...claims.keys()].filter((id) => mongoose.Types.ObjectId.isValid(id));
for (let i = 0; i < ids.length; i += 500) {
  const batch = ids.slice(i, i + 500);
  const rows = await bookings
    .find(
      { _id: { $in: batch.map((id) => new mongoose.Types.ObjectId(id)) } },
      { projection: { bookingId: 1, customerId: 1, eventGroupId: 1 } }
    )
    .toArray();
  const found = new Set(rows.map((r) => String(r._id)));
  for (const id of batch) {
    if (!found.has(id)) report.review.push({ bookingId: id, reason: "booking no longer exists" });
  }
  for (const row of rows) {
    const claim = claims.get(String(row._id));
    if (claim.conflict) continue;
    if (row.eventGroupId === claim.group) {
      report.alreadyGrouped++;
      continue;
    }
    if (row.eventGroupId) {
      report.review.push({ bookingId: row.bookingId, reason: "already has a different eventGroupId", has: row.eventGroupId, wouldBe: claim.group });
      continue;
    }
    if (String(row.customerId ?? "") !== claim.customerId) {
      report.review.push({ bookingId: row.bookingId, reason: "customer differs from the checkout payment's", bookingCustomer: row.customerId ?? null, paymentCustomer: claim.customerId });
      continue;
    }
    report.toUpdate++;
    ops.push({
      updateOne: {
        // eventGroupId: null in the filter keeps a concurrent write safe.
        filter: { _id: row._id, eventGroupId: null },
        update: { $set: { eventGroupId: claim.group } },
      },
    });
  }
}

if (APPLY && ops.length) {
  for (let i = 0; i < ops.length; i += 500) {
    const result = await bookings.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    report.updated += result.modifiedCount;
  }
}

console.log(`Database: ${connected} (${report.mode})`);
console.log(`Checkout bookings found via payments: ${report.checkoutBookingsFound}`);
console.log(`Already grouped:                       ${report.alreadyGrouped}`);
console.log(`${APPLY ? "Updated" : "Would update"}:                          ${APPLY ? report.updated : report.toUpdate}`);
console.log(`Needs manual review:                   ${report.review.length}`);
for (const r of report.review.slice(0, 20)) console.log("  -", JSON.stringify(r));
if (report.review.length > 20) console.log(`  … ${report.review.length - 20} more (use --report)`);
if (REPORT_PATH) {
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`Full report: ${REPORT_PATH}`);
}

await mongoose.disconnect();
