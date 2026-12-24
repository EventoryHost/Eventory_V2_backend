/**
 * Repair payments that were taken at Cashfree but never reached the booking
 * ("token paid, still shows unpaid").
 *
 * Usage (reads MONGO_URI from .env; DB_NAME optional):
 *   node reconcile_payments.mjs <id> [<id> ...]            # look up + report only
 *   node reconcile_payments.mjs --apply --confirm-db <dbname> <id> ...   # also repair
 *   node reconcile_payments.mjs --all-stuck                # report every stuck payment
 *   node reconcile_payments.mjs --apply --confirm-db <dbname> --all-stuck
 *
 * <id> may be a bookingId (EVTY...), a Cashfree order id (pay_...), or a
 * Payment _id. "Stuck" = PENDING for over 3 minutes, or PAID but never applied
 * to its booking. Repairing asks Cashfree for the real status first, so a
 * genuinely unpaid order is never marked paid. Needs the Cashfree keys in .env.
 */
import "dotenv/config";
import mongoose from "mongoose";
import Payment from "./src/models/Payment.js";
import Booking from "./src/models/Booking.js";
import { reconcilePayment } from "./src/controllers/customerPaymentController.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const ALL = args.includes("--all-stuck");
const confirmIdx = args.indexOf("--confirm-db");
const CONFIRM_DB = confirmIdx >= 0 ? args[confirmIdx + 1] : undefined;
const ids = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--confirm-db");

if (!process.env.MONGO_URI) {
  console.error("MONGO_URI is not set.");
  process.exit(1);
}
await mongoose.connect(process.env.MONGO_URI, process.env.DB_NAME ? { dbName: process.env.DB_NAME } : {});
if (APPLY && CONFIRM_DB !== mongoose.connection.db.databaseName) {
  console.error(`Refusing to write: connected to "${mongoose.connection.db.databaseName}", but --confirm-db is "${CONFIRM_DB ?? ""}".`);
  await mongoose.disconnect();
  process.exit(1);
}
console.log(`Connected to "${mongoose.connection.db.databaseName}"${APPLY ? " — APPLY mode" : " — report only"}`);

const payments = new Map();
const add = (list) => list.forEach((p) => payments.set(String(p._id), p));

for (const id of ids) {
  const found = [];
  found.push(...(await Payment.find({ cfOrderId: id })));
  if (mongoose.Types.ObjectId.isValid(id)) found.push(...(await Payment.find({ _id: id })));
  const bookings = await Booking.find({ bookingId: id }).select("_id bookingId checkoutSessionId totalReceived paymentMilestones").lean();
  for (const b of bookings) {
    console.log(`Booking ${b.bookingId}: totalReceived=${b.totalReceived}, milestones=${JSON.stringify((b.paymentMilestones || []).map((m) => [m.title, m.amount, m.status]))}`);
    found.push(...(await Payment.find({ $or: [{ bookingId: String(b._id) }, { createdBookingIds: String(b._id) }, ...(b.checkoutSessionId ? [{ checkoutSessionId: b.checkoutSessionId }] : [])] })));
  }
  if (!found.length) console.log(`${id}: no booking or payment matched.`);
  add(found);
}

if (ALL) {
  add(
    await Payment.find({
      $or: [
        { status: "PENDING", createdAt: { $lte: new Date(Date.now() - 3 * 60 * 1000) } },
        { status: "PAID", bookingCreated: { $ne: true }, applyOutcome: null },
      ],
    })
  );
}

for (const payment of payments.values()) {
  console.log(
    `Payment ${payment._id} ${payment.cfOrderId}: type=${payment.paymentType} status=${payment.status} amount=${payment.amount} applied=${payment.bookingCreated} outcome=${payment.applyOutcome ?? "-"} createdAt=${payment.createdAt?.toISOString()}`
  );
  if (!APPLY) continue;
  try {
    console.log(`  -> ${await reconcilePayment(payment)}`);
  } catch (error) {
    console.error(`  -> failed: ${error.message}`);
  }
}

await mongoose.disconnect();
process.exit(0);
