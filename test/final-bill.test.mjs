/**
 * Final bill — auto-complete and the final invoice, against a THROWAWAY
 * database (eventory_eventgroup_test_<ts>), dropped afterwards.
 *
 *   node --test test/final-bill.test.mjs
 */
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

process.env.WHATSAPP_NOTIFICATIONS_ENABLED = "false";
const DB = `eventory_eventgroup_test_${Date.now()}`;
assert.match(DB, /^eventory_eventgroup_test_\d+$/);
await mongoose.connect(process.env.MONGO_URI, { dbName: DB });
assert.equal(mongoose.connection.db.databaseName, DB, "refusing to run outside the throwaway database");

const { default: app } = await import("../src/app.js");
const { default: Booking } = await import("../src/models/Booking.js");
const { default: Customer } = await import("../src/models/Customer.js");
const { default: FinalInvoice } = await import("../src/models/FinalInvoice.js");
const { default: Invoice } = await import("../src/models/Invoice.js");
const { runNotificationJobs } = await import("../src/services/notificationScheduler.js");

let server;
let BASE;
before(async () => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  BASE = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  if (mongoose.connection.db.databaseName === DB) {
    for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
      await mongoose.connection.db.dropCollection(name).catch(() => mongoose.connection.db.collection(name).deleteMany({}));
    }
  }
  await mongoose.disconnect();
});

const DAY = 86400000;
let seq = 0;
const makeCustomer = async () => {
  const customer = await Customer.create({ name: "Final Bill", phone: `96${String(Date.now() % 1e5).padStart(5, "0")}${String(++seq).padStart(3, "0")}`, isPhoneVerified: true });
  return { customer, auth: { Authorization: `Bearer ${jwt.sign({ id: customer.id, role: "customer" }, process.env.JWT_SECRET, { expiresIn: "1h" })}` } };
};
const paidMilestones = () => [
  { title: "Booking token", amount: 10000, status: "Received", receivedDate: new Date(Date.now() - 30 * DAY) },
  { title: "Final payment", amount: 20000, status: "Received", receivedDate: new Date(Date.now() - DAY) },
];
const makeBooking = (customerId, { daysAgo = 3, ...over } = {}) =>
  Booking.create({
    bookingId: `EVTFB${Date.now()}${++seq}`,
    vendorId: `VENFB${seq}`,
    packageId: new mongoose.Types.ObjectId().toString(),
    customerId: String(customerId),
    customer: { name: "Final Bill", phone: "+919000000001" },
    eventType: "Birthday",
    eventDate: new Date(Date.now() - daysAgo * DAY),
    startTime: "10:00",
    endTime: "12:00",
    status: "Confirmed",
    confirmedAt: new Date(Date.now() - 40 * DAY),
    paymentType: "AdvancePaid",
    packageSnapshot: { name: "Stage" },
    pricing: { basePrice: 25000, taxRatePct: 0 },
    totalAmount: 30000,
    totalReceived: 30000,
    paymentMilestones: paidMilestones(),
    setupCompletedAt: new Date(Date.now() - daysAgo * DAY),
    ...over,
  });

test("auto-complete: paid + teardown done completes; unpaid, open charge, or too early stays; 48 h fallback", async () => {
  const { customer } = await makeCustomer();
  const now = new Date();
  const done = await makeBooking(customer._id, { daysAgo: 1, teardownCompletedAt: new Date(Date.now() - 0.9 * DAY) });
  const unpaid = await makeBooking(customer._id, {
    daysAgo: 3,
    teardownCompletedAt: new Date(),
    totalReceived: 10000,
    paymentMilestones: [paidMilestones()[0], { title: "Final payment", amount: 20000, status: "PaymentDue" }],
  });
  const charge = await makeBooking(customer._id, {
    daysAgo: 1,
    teardownCompletedAt: new Date(),
    extraCharges: [{ title: "Fog", amount: 1000, tax: 0, total: 1000, status: "OnHold", raisedBy: { kind: "Vendor" }, raisedAt: new Date() }],
  });
  const noTeardownRecent = await makeBooking(customer._id, { daysAgo: 1 });
  const noTeardownOld = await makeBooking(customer._id, { daysAgo: 4 });

  await runNotificationJobs(now);
  const status = async (b) => (await Booking.findById(b._id)).status;
  assert.equal(await status(done), "Completed");
  assert.equal(await status(unpaid), "Confirmed");
  assert.equal(await status(charge), "Confirmed");
  assert.equal(await status(noTeardownRecent), "Confirmed", "waits up to 48 h for teardown");
  const old = await Booking.findById(noTeardownOld._id);
  assert.equal(old.status, "Completed");
  assert.match(old.notes, /Completed automatically: fully paid and 48 hours after the event/);
  assert.equal(old.teardownCompletedAt, null, "a teardown the vendor never marked is not invented");
  assert.ok((await Booking.findById(done._id)).completedAt);
});

test("auto-complete can be switched off", async () => {
  const { customer } = await makeCustomer();
  const b = await makeBooking(customer._id, { daysAgo: 1, teardownCompletedAt: new Date() });
  process.env.BOOKING_AUTO_COMPLETE = "off";
  try {
    await runNotificationJobs(new Date());
    assert.equal((await Booking.findById(b._id)).status, "Confirmed");
  } finally {
    delete process.env.BOOKING_AUTO_COMPLETE;
  }
});

const invoice = (bookingId, auth) => fetch(`${BASE}/customer/bookings/${bookingId}/invoice`, { headers: auth });

test("invoice: fully paid → the final invoice (itemised, reconciles), issued once, re-issued when a later charge is paid", async () => {
  const { customer, auth } = await makeCustomer();
  const b = await makeBooking(customer._id, {
    daysAgo: 1,
    pricing: { basePrice: 25000, additionalCharges: 2000, taxRatePct: 0 },
    extraCharges: [{ title: "Arch", amount: 2000, tax: 0, total: 2000, status: "Approved", raisedBy: { kind: "Vendor" }, raisedAt: new Date() }],
    convenienceFee: 1250.5,
    totalAmount: 27000,
    totalReceived: 28300,
    paymentMilestones: [
      { title: "Booking token", amount: 10000, status: "Received", receivedDate: new Date(Date.now() - 30 * DAY) },
      { title: "Final payment", amount: 16300, status: "Received", receivedDate: new Date(Date.now() - DAY) },
      { title: "Extra: Arch", amount: 2000, status: "Received", receivedDate: new Date(Date.now() - DAY) },
    ],
  });
  const res = await invoice(b.bookingId, auth);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal((await res.arrayBuffer()).byteLength > 1000, true);

  const [inv] = await FinalInvoice.find({ bookingId: String(b._id) }).lean();
  assert.deepEqual(inv.lineItems.map((l) => l.label), ["Stage", "Extra: Arch", "Service & security fee", "Round-off"]);
  assert.equal(inv.totalAmount, 28300);
  assert.equal(inv.roundOff, 49.5, "₹28,300 paid − ₹27,000 − ₹1,250.50 fee");
  assert.equal(await Invoice.countDocuments({ bookingId: String(b._id) }), 0, "no provisional invoice needed");

  await invoice(b.bookingId, auth);
  assert.equal(await FinalInvoice.countDocuments({ bookingId: String(b._id) }), 1, "issued once");

  // A charge approved and paid after the final payment → revision 2.
  await Booking.updateOne(
    { _id: b._id },
    {
      $set: { totalReceived: 29480, "pricing.additionalCharges": 3180, totalAmount: 28180 },
      $push: {
        extraCharges: { title: "Lights", amount: 1180, tax: 0, total: 1180, status: "Approved", raisedBy: { kind: "Vendor" }, raisedAt: new Date() },
        paymentMilestones: { title: "Extra: Lights", amount: 1180, status: "Received", receivedDate: new Date() },
      },
    }
  );
  await invoice(b.bookingId, auth);
  const revs = await FinalInvoice.find({ bookingId: String(b._id) }).sort({ revision: 1 }).lean();
  assert.deepEqual(revs.map((r) => [r.revision, r.totalAmount]), [[1, 28300], [2, 29480]]);
});

test("invoice: not fully paid → the provisional invoice as before; a 'VEN…' vendor id no longer 500s", async () => {
  const { customer, auth } = await makeCustomer();
  const b = await makeBooking(customer._id, {
    totalReceived: 10000,
    paymentMilestones: [paidMilestones()[0], { title: "Final payment", amount: 20000, status: "PaymentDue" }],
  });
  const res = await invoice(b.bookingId, auth);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(await Invoice.countDocuments({ bookingId: String(b._id) }), 1);
  assert.equal(await FinalInvoice.countDocuments({ bookingId: String(b._id) }), 0);
  const other = await makeCustomer();
  assert.equal((await invoice(b.bookingId, other.auth)).status, 404, "another customer's booking");
});
