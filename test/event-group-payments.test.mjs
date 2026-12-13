/**
 * Event groups + combined event payment — integration tests.
 *
 *   node --test test/event-group-payments.test.mjs
 *
 * Boots the real Express app against a THROWAWAY database on the MONGO_URI
 * cluster (eventory_eventgroup_test_<timestamp>), seeds it, exercises the
 * HTTP API end to end, and drops it afterwards. Nothing touches dev/prod
 * data. Cashfree is never called: the shared client's PGCreateOrder /
 * PGFetchOrder are replaced with fakes, and webhooks are signed with a
 * test-only secret so the real signature check runs.
 *
 * Covers:
 *   - GET /customer/bookings/:id/group — checkout groups, the legacy
 *     same-day fallback, ownership (another customer's booking sharing the
 *     group id is never returned).
 *   - POST /customer/payments/event-milestones — validation, server-side
 *     pricing, idempotent reuse.
 *   - Crediting a PAID combined payment via the webhook: every milestone
 *     once, webhook retry, webhook/poll race, a milestone already paid
 *     elsewhere, vendor payout ledger rows, status endpoint.
 *   - migrate_booking_event_groups.mjs — dry run, apply, review cases.
 */
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import crypto from "crypto";
import { execFileSync } from "child_process";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

process.env.VENDOR_AUTH_MODE = "off";
process.env.CONVENIENCE_FEE_DISABLED = process.env.CONVENIENCE_FEE_DISABLED ?? "true";
process.env.CASHFREE_CLIENT_SECRET_PG = "test-webhook-secret";
process.env.CASHFREE_CLIENT_ID_PG = process.env.CASHFREE_CLIENT_ID_PG || "test-client";

const DB = `eventory_eventgroup_test_${Date.now()}`;
assert.match(DB, /^eventory_eventgroup_test_\d+$/);
await mongoose.connect(process.env.MONGO_URI, { dbName: DB });
assert.equal(mongoose.connection.db.databaseName, DB, "refusing to run outside the throwaway database");

const { default: app } = await import("../src/app.js");
const { default: cashfree } = await import("../src/config/cashfree.js");
const { default: Booking } = await import("../src/models/Booking.js");
const { default: Customer } = await import("../src/models/Customer.js");
const { default: Payment } = await import("../src/models/Payment.js");
const { default: Transaction } = await import("../src/models/Transaction.js");
const { applyCombinedPaymentToBookings } = await import("../src/services/milestonePaymentService.js");

// ── fake Cashfree ──────────────────────────────────────────────────────────
const orders = new Map(); // cfOrderId -> { amount, status }
const createdOrders = [];
cashfree.PGCreateOrder = async (body) => {
  createdOrders.push(body);
  orders.set(body.order_id, { amount: body.order_amount, status: "ACTIVE" });
  return { data: { payment_session_id: `session_${body.order_id}` } };
};
cashfree.PGFetchOrder = async (id) => ({ data: { order_status: orders.get(id)?.status ?? "EXPIRED" } });
cashfree.PGOrderFetchPayments = async () => ({ data: [] });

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

// ── helpers ────────────────────────────────────────────────────────────────
const call = async (method, path, body, headers = {}) => {
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: raw,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};

let seq = 0;
const customerToken = async () => {
  const phone = `97${String(Date.now() % 1e5).padStart(5, "0")}${String(++seq).padStart(3, "0")}`;
  const customer = await Customer.create({ name: "Test Customer", phone, isPhoneVerified: true });
  const token = jwt.sign({ id: customer.id, role: "customer" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  return { customer, auth: { Authorization: `Bearer ${token}` } };
};

/** 12 Dec 2026, IST — the prototype's event day. */
const IST_DAY = (h = 13, m = 30, dayOffset = 0) => new Date(Date.UTC(2026, 11, 12 + dayOffset, h, m) - 330 * 60000);

const makeBooking = async (customer, over = {}) => {
  const n = ++seq;
  return Booking.create({
    bookingId: `EVTTEST${Date.now()}${n}`,
    vendorId: new mongoose.Types.ObjectId().toString(),
    packageId: new mongoose.Types.ObjectId().toString(),
    customerId: String(customer._id),
    customer: { name: customer.name, phone: `+91${customer.phone}` },
    eventType: "Birthday",
    eventDate: IST_DAY(),
    startTime: "13:30",
    endTime: "17:30",
    status: "Confirmed",
    paymentType: "AdvancePaid",
    packageSnapshot: { name: `Package ${n}` },
    totalAmount: 30000,
    totalReceived: 10000,
    paymentMilestones: [
      { title: "Booking token", amount: 10000, status: "Received", receivedDate: new Date() },
      { title: "Payment 2", amount: 8000, status: "PaymentDue", dueDate: IST_DAY(0, 0, -10) },
      { title: "Final payment", amount: 12000, status: "Pending", dueDate: IST_DAY() },
    ],
    ...over,
  });
};

const signedWebhook = async (cfOrderId, type = "PAYMENT_SUCCESS_WEBHOOK") => {
  const raw = JSON.stringify({ type, data: { order: { order_id: cfOrderId }, payment: { payment_status: "SUCCESS" } } });
  const timestamp = String(Date.now());
  const signature = crypto.createHmac("sha256", process.env.CASHFREE_CLIENT_SECRET_PG).update(timestamp + raw).digest("base64");
  const res = await fetch(`${BASE}/customer/payments/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-webhook-timestamp": timestamp, "x-webhook-signature": signature },
    body: raw,
  });
  return { status: res.status, data: await res.json() };
};

const milestone = (booking, title) => booking.paymentMilestones.find((m) => m.title === title);
const ref = (booking, title) => ({ bookingId: booking.bookingId, milestoneId: String(milestone(booking, title)._id) });

// ── GET /customer/bookings/:id/group ───────────────────────────────────────

test("group: a checkout's bookings come back together, opened booking first", async () => {
  const { customer, auth } = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const birthday = await makeBooking(customer, { eventGroupId: group });
  const mehndi = await makeBooking(customer, { eventGroupId: group, eventType: "Mehndi", startTime: "19:00", endTime: "00:30" });
  const nextDay = await makeBooking(customer, { eventGroupId: group, eventType: "Sangeet", eventDate: IST_DAY(18, 0, 1) });
  // Same customer, same day, NOT in the checkout — must stay out.
  await makeBooking(customer);

  const res = await call("GET", `/customer/bookings/${mehndi.bookingId}/group`, undefined, auth);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.eventGroupId, group);
  assert.equal(res.data.focalBookingId, mehndi.bookingId);
  const refs = res.data.bookings.map((d) => d.booking.bookingId);
  assert.equal(refs[0], mehndi.bookingId, "opened booking first");
  assert.deepEqual(new Set(refs), new Set([birthday.bookingId, mehndi.bookingId, nextDay.bookingId]));
  // Same shape as GET /:bookingId.
  for (const d of res.data.bookings) {
    assert.ok(d.priceBreakdown && Array.isArray(d.paymentTimeline) && d.cancellationPolicy, "detail shape");
  }
});

test("group: another customer's booking that shares the group id is never returned", async () => {
  const a = await customerToken();
  const b = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const mine = await makeBooking(a.customer, { eventGroupId: group });
  const theirs = await makeBooking(b.customer, { eventGroupId: group });

  const res = await call("GET", `/customer/bookings/${mine.bookingId}/group`, undefined, a.auth);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.bookings.map((d) => d.booking.bookingId), [mine.bookingId]);

  const peek = await call("GET", `/customer/bookings/${theirs.bookingId}/group`, undefined, a.auth);
  assert.equal(peek.status, 404, "someone else's booking 404s");
});

test("group: bookings made outside checkout fall back to same event type + IST day", async () => {
  const { customer, auth } = await customerToken();
  const morning = await makeBooking(customer, { startTime: "00:30", endTime: "02:00", eventDate: IST_DAY(0, 30) });
  const evening = await makeBooking(customer, { eventDate: IST_DAY(23, 0) });
  await makeBooking(customer, { eventType: "Mehndi" }); // other event type
  await makeBooking(customer, { eventDate: IST_DAY(13, 0, 1) }); // next day
  await makeBooking(customer, { eventGroupId: "some-checkout" }); // a checkout's booking

  const res = await call("GET", `/customer/bookings/${morning.bookingId}/group`, undefined, auth);
  assert.equal(res.status, 200);
  assert.deepEqual(new Set(res.data.bookings.map((d) => d.booking.bookingId)), new Set([morning.bookingId, evening.bookingId]));
});

test("group: invalid and unknown ids", async () => {
  const { auth } = await customerToken();
  assert.equal((await call("GET", `/customer/bookings/not-an-id/group`, undefined, auth)).status, 400);
  assert.equal((await call("GET", `/customer/bookings/EVTNOPE/group`, undefined, auth)).status, 404);
  assert.equal((await call("GET", `/customer/bookings/EVTNOPE/group`)).status, 401);
});

// ── POST /customer/payments/event-milestones ───────────────────────────────

test("combined: validation — outside the event, paid, cancelled, duplicate, empty", async () => {
  const { customer, auth } = await customerToken();
  const other = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const a = await makeBooking(customer, { eventGroupId: group });
  const cancelled = await makeBooking(customer, { eventGroupId: group, status: "Cancelled" });
  const outsider = await makeBooking(customer); // same customer, different event
  const stranger = await makeBooking(other.customer, { eventGroupId: group });
  const pay = (milestones) => call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones }, auth);

  assert.equal((await pay([])).status, 400, "empty");
  assert.equal((await pay([ref(a, "Payment 2"), ref(a, "Payment 2")])).status, 400, "duplicate");
  assert.equal((await pay([ref(outsider, "Payment 2")])).status, 404, "other event");
  assert.equal((await pay([ref(stranger, "Payment 2")])).status, 404, "other customer");
  assert.equal((await pay([ref(cancelled, "Payment 2")])).status, 410, "cancelled");
  const paid = await pay([ref(a, "Booking token")]);
  assert.equal(paid.status, 409);
  assert.equal(paid.data.code, "ALREADY_PAID");
  assert.equal((await pay([{ bookingId: a.bookingId, milestoneId: new mongoose.Types.ObjectId().toString() }])).status, 404);
  assert.equal(createdOrders.length, 0, "no Cashfree order for any refused request");
});

test("combined: prices from stored milestones, ignores client amounts, reuses a pending order", async () => {
  const { customer, auth } = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const a = await makeBooking(customer, { eventGroupId: group });
  const b = await makeBooking(customer, { eventGroupId: group, eventType: "Mehndi" });
  const before = createdOrders.length;

  const body = {
    bookingId: a.bookingId,
    // amount is not part of the schema; it must have no effect
    milestones: [ref(b, "Payment 2"), { ...ref(a, "Payment 2"), amount: 1 }],
  };
  const res = await call("POST", `/customer/payments/event-milestones`, body, auth);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.amount, 16000);
  assert.equal(createdOrders.length, before + 1);
  assert.equal(createdOrders.at(-1).order_amount, 16000);

  const payment = await Payment.findById(res.data.paymentId).lean();
  assert.equal(payment.paymentType, "Combined");
  assert.equal(payment.eventGroupId, group);
  assert.equal(payment.items.length, 2);
  assert.ok(payment.items.every((i) => i.amount === 8000 && i.appliedAt === null));

  // Same milestones in a different order → the same pending order.
  const again = await call("POST", `/customer/payments/event-milestones`, { bookingId: b.bookingId, milestones: [ref(a, "Payment 2"), ref(b, "Payment 2")] }, auth);
  assert.equal(again.status, 200);
  assert.equal(again.data.paymentId, res.data.paymentId);
  assert.equal(createdOrders.length, before + 1, "no second Cashfree order");

  // A different set is a different order.
  const more = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones: [ref(a, "Payment 2"), ref(b, "Payment 2"), ref(a, "Final payment")] }, auth);
  assert.equal(more.status, 201);
  assert.notEqual(more.data.paymentId, res.data.paymentId);
});

test("combined: refuses with AMOUNT_CHANGED when the shown total no longer matches, and charges it when it does", async () => {
  const { customer, auth } = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const a = await makeBooking(customer, { eventGroupId: group });
  const b = await makeBooking(customer, { eventGroupId: group, eventType: "Mehndi" });
  const milestones = [ref(a, "Payment 2"), ref(b, "Payment 2")];
  const before = createdOrders.length;

  // The vendor raised b's instalment after the page loaded (8000 → 8250.5).
  await Booking.updateOne(
    { _id: b._id, "paymentMilestones._id": milestones[1].milestoneId },
    { $set: { "paymentMilestones.$.amount": 8250.5 } }
  );
  const stale = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones, expectedAmount: 16000 }, auth);
  assert.equal(stale.status, 409, JSON.stringify(stale.data));
  assert.equal(stale.data.code, "AMOUNT_CHANGED");
  assert.equal(stale.data.amount, 16250.5);
  assert.equal(createdOrders.length, before, "no Cashfree order for a figure the customer wasn't shown");

  // A paisa off is still a different amount.
  const paisa = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones, expectedAmount: 16250.49 }, auth);
  assert.equal(paisa.status, 409);

  const ok = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones, expectedAmount: 16250.5 }, auth);
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.amount, 16250.5);
  assert.equal(createdOrders.at(-1).order_amount, 16250.5);

  const bad = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones, expectedAmount: -5 }, auth);
  assert.equal(bad.status, 400);
});

test("combined: a PAID webhook credits every milestone once; retries change nothing", async () => {
  const { customer, auth } = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const a = await makeBooking(customer, { eventGroupId: group });
  const b = await makeBooking(customer, { eventGroupId: group, eventType: "Mehndi" });

  const res = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones: [ref(a, "Payment 2"), ref(b, "Payment 2"), ref(b, "Final payment")] }, auth);
  assert.equal(res.status, 201);
  orders.get(res.data.cfOrderId).status = "PAID";

  const hook = await signedWebhook(res.data.cfOrderId);
  assert.equal(hook.status, 200);
  assert.equal(hook.data.status, "SUCCESS", JSON.stringify(hook.data));

  const [a2, b2] = await Promise.all([Booking.findById(a._id), Booking.findById(b._id)]);
  assert.equal(milestone(a2, "Payment 2").status, "Received");
  assert.equal(milestone(a2, "Final payment").status, "Pending", "not in the order — untouched");
  assert.equal(milestone(b2, "Payment 2").status, "Received");
  assert.equal(milestone(b2, "Final payment").status, "Received");
  assert.equal(a2.totalReceived, 18000);
  assert.equal(b2.totalReceived, 30000);
  assert.equal(b2.paymentType, "FullPaid");

  const payment = await Payment.findById(res.data.paymentId).lean();
  assert.equal(payment.status, "PAID");
  assert.equal(payment.bookingCreated, true);
  assert.ok(payment.items.every((i) => i.appliedAt && i.outcome === "credited"));

  const ledger = await Transaction.find({ bookingId: { $in: [a.bookingId, b.bookingId] } }).lean();
  assert.equal(ledger.length, 3, "one vendor payout row per credited milestone");

  // Retry: Cashfree redelivers the same webhook.
  await signedWebhook(res.data.cfOrderId);
  const [a3, b3] = await Promise.all([Booking.findById(a._id), Booking.findById(b._id)]);
  assert.equal(a3.totalReceived, 18000);
  assert.equal(b3.totalReceived, 30000);
  assert.equal(await Transaction.countDocuments({ bookingId: { $in: [a.bookingId, b.bookingId] } }), 3);

  // Status endpoint: points the return page back at the event.
  const status = await call("GET", `/customer/payments/${res.data.paymentId}`, undefined, auth);
  assert.equal(status.status, 200);
  assert.equal(status.data.paymentStatus, "PAID");
  assert.equal(status.data.paymentType, "Combined");
  assert.ok([String(a._id), String(b._id)].includes(status.data.bookingId));
});

test("combined: an unsigned or forged webhook is refused", async () => {
  const res = await fetch(`${BASE}/customer/payments/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-webhook-timestamp": "1", "x-webhook-signature": "forged" },
    body: JSON.stringify({ type: "PAYMENT_SUCCESS_WEBHOOK", data: { order: { order_id: "x" } } }),
  });
  assert.equal(res.status, 400);
});

test("combined: the webhook and the status poll racing credit each milestone once", async () => {
  const { customer, auth } = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const a = await makeBooking(customer, { eventGroupId: group });
  const b = await makeBooking(customer, { eventGroupId: group, eventType: "Mehndi" });
  const res = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones: [ref(a, "Payment 2"), ref(b, "Payment 2")] }, auth);
  await Payment.updateOne({ _id: res.data.paymentId }, { $set: { status: "PAID", paidAt: new Date() } });
  const payment = await Payment.findById(res.data.paymentId);

  // Five concurrent appliers on the same paid payment.
  await Promise.all(Array.from({ length: 5 }, () => applyCombinedPaymentToBookings(payment)));

  const [a2, b2] = await Promise.all([Booking.findById(a._id), Booking.findById(b._id)]);
  assert.equal(a2.totalReceived, 18000);
  assert.equal(b2.totalReceived, 18000);
  assert.equal(await Transaction.countDocuments({ bookingId: { $in: [a.bookingId, b.bookingId] } }), 2);
  const fresh = await Payment.findById(res.data.paymentId).lean();
  assert.equal(fresh.bookingCreated, true);
});

test("combined: a milestone paid some other way first is flagged, not credited twice", async () => {
  const { customer, auth } = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const a = await makeBooking(customer, { eventGroupId: group });
  const b = await makeBooking(customer, { eventGroupId: group, eventType: "Mehndi" });
  const res = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones: [ref(a, "Payment 2"), ref(b, "Payment 2")] }, auth);

  // Meanwhile b's Payment 2 is paid separately (e.g. the single-milestone flow).
  await Booking.updateOne(
    { _id: b._id, "paymentMilestones._id": milestone(b, "Payment 2")._id },
    { $set: { "paymentMilestones.$.status": "Received", totalReceived: 18000 } }
  );

  orders.get(res.data.cfOrderId).status = "PAID";
  await signedWebhook(res.data.cfOrderId);

  const b2 = await Booking.findById(b._id);
  assert.equal(b2.totalReceived, 18000, "not credited a second time");
  const payment = await Payment.findById(res.data.paymentId).lean();
  const outcome = (bk) => payment.items.find((i) => i.bookingId === String(bk._id)).outcome;
  assert.equal(outcome(a), "credited");
  assert.equal(outcome(b), "already_paid");
  assert.equal(payment.bookingCreated, true);
});

test("combined: the vendor raised a milestone after the order — the paid part is credited, the rest stays due", async () => {
  const { customer, auth } = await customerToken();
  const a = await makeBooking(customer, { eventGroupId: new mongoose.Types.ObjectId().toString() });
  const res = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones: [ref(a, "Payment 2")] }, auth);
  await Booking.updateOne(
    { _id: a._id, "paymentMilestones._id": milestone(a, "Payment 2")._id },
    { $set: { "paymentMilestones.$.amount": 9000 } }
  );
  orders.get(res.data.cfOrderId).status = "PAID";
  await signedWebhook(res.data.cfOrderId);

  const a2 = await Booking.findById(a._id);
  assert.equal(a2.totalReceived, 18000);
  assert.equal(milestone(a2, "Payment 2").amount, 1000);
  assert.notEqual(milestone(a2, "Payment 2").status, "Received");
  assert.equal(milestone(a2, "Payment 2 (part paid)").amount, 8000);
});

// ── migrate_booking_event_groups.mjs ───────────────────────────────────────

test("backfill: dry run writes nothing; apply groups checkout bookings and reports the rest", async () => {
  const { customer } = await customerToken();
  const other = await customerToken();
  const session = new mongoose.Types.ObjectId().toString();
  const session2 = new mongoose.Types.ObjectId().toString();
  const x = await makeBooking(customer, { eventGroupId: null });
  const y = await makeBooking(customer, { eventGroupId: null });
  const wrongOwner = await makeBooking(other.customer, { eventGroupId: null });
  const twice = await makeBooking(customer, { eventGroupId: null });
  const walkIn = await makeBooking(customer, { eventGroupId: null });

  const tokenPayment = (sessionId, ids) =>
    Payment.create({
      checkoutSessionId: sessionId,
      customerId: String(customer._id),
      paymentType: "Token",
      amount: 1,
      cfOrderId: `cf_${new mongoose.Types.ObjectId()}`,
      idempotencyKey: `k_${new mongoose.Types.ObjectId()}`,
      status: "PAID",
      createdBookingIds: ids.map((b) => String(b._id)),
    });
  await tokenPayment(session, [x, y, wrongOwner, twice]);
  await tokenPayment(session2, [twice]);

  const run = (...extra) =>
    execFileSync(process.execPath, ["migrate_booking_event_groups.mjs", "--db", DB, ...extra], { encoding: "utf8" });

  const dry = run();
  assert.match(dry, /Would update:\s+2/);
  assert.equal((await Booking.findById(x._id)).eventGroupId, null, "dry run wrote nothing");

  assert.throws(() => run("--apply", "--confirm-db", "wrong_db"), "refuses a mismatched --confirm-db");
  assert.equal((await Booking.findById(x._id)).eventGroupId, null);

  const applied = run("--apply", "--confirm-db", DB);
  assert.match(applied, /Updated:\s+2/);
  assert.match(applied, /Needs manual review:\s+2/);
  assert.equal((await Booking.findById(x._id)).eventGroupId, session);
  assert.equal((await Booking.findById(y._id)).eventGroupId, session);
  assert.equal((await Booking.findById(wrongOwner._id)).eventGroupId, null, "owner mismatch left alone");
  assert.equal((await Booking.findById(twice._id)).eventGroupId, null, "two checkouts left alone");
  assert.equal((await Booking.findById(walkIn._id)).eventGroupId, null, "no checkout payment left alone");

  const rerun = run("--apply", "--confirm-db", DB);
  assert.match(rerun, /Updated:\s+0/, "idempotent");
});

// ── regression: the single-milestone flow shares the refactored credit code ──

test("regression: POST /milestone + PAID webhook still credits exactly one milestone once", async () => {
  const { customer, auth } = await customerToken();
  const a = await makeBooking(customer);
  const res = await call("POST", `/customer/payments/milestone`, ref(a, "Payment 2"), auth);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  orders.get(res.data.cfOrderId).status = "PAID";
  await signedWebhook(res.data.cfOrderId);
  await signedWebhook(res.data.cfOrderId);

  const a2 = await Booking.findById(a._id);
  assert.equal(milestone(a2, "Payment 2").status, "Received");
  assert.equal(a2.totalReceived, 18000);
  assert.equal(await Transaction.countDocuments({ bookingId: a.bookingId }), 1);
  const status = await call("GET", `/customer/payments/${res.data.paymentId}`, undefined, auth);
  assert.equal(status.data.paymentType, "Milestone");
  assert.equal(status.data.bookingId, String(a._id));
});

// ── GET/POST /admin/payments — double payments needing settlement ──────────

test("settlement: a combined item paid twice is listed, settled once, then drops off the open list", async () => {
  const { customer, auth } = await customerToken();
  const group = new mongoose.Types.ObjectId().toString();
  const a = await makeBooking(customer, { eventGroupId: group });
  const b = await makeBooking(customer, { eventGroupId: group, eventType: "Mehndi" });
  const res = await call("POST", `/customer/payments/event-milestones`, { bookingId: a.bookingId, milestones: [ref(a, "Payment 2"), ref(b, "Payment 2")] }, auth);
  await Booking.updateOne(
    { _id: b._id, "paymentMilestones._id": milestone(b, "Payment 2")._id },
    { $set: { "paymentMilestones.$.status": "Received", totalReceived: 18000 } }
  );
  orders.get(res.data.cfOrderId).status = "PAID";
  await signedWebhook(res.data.cfOrderId);

  const list = await call("GET", `/admin/payments/needs-settlement`);
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const row = list.data.data.find((r) => r.paymentId === res.data.paymentId);
  assert.ok(row, "the double payment is listed");
  assert.equal(row.outcome, "already_paid");
  assert.equal(row.amount, 8000);
  assert.equal(row.bookingId, b.bookingId);
  assert.equal(row.milestone.status, "Received");
  assert.ok(!list.data.data.some((r) => r.paymentId === res.data.paymentId && r.bookingId === a.bookingId), "the credited item is not listed");
  assert.ok(list.data.owed >= 8000);

  const mId = String(milestone(b, "Payment 2")._id);
  const bad = await call("POST", `/admin/payments/${res.data.paymentId}/settle`, { action: "refunded", note: "x" });
  assert.equal(bad.status, 400, "note too short / no milestoneId");
  const noItem = await call("POST", `/admin/payments/${res.data.paymentId}/settle`, { action: "refunded", note: "Refunded in Cashfree" });
  assert.equal(noItem.status, 400, "a combined payment needs milestoneId");
  const credited = await call("POST", `/admin/payments/${res.data.paymentId}/settle`, {
    milestoneId: String(milestone(a, "Payment 2")._id), action: "refunded", note: "Refunded in Cashfree",
  });
  assert.equal(credited.status, 409);
  assert.equal(credited.data.code, "NOTHING_TO_SETTLE");

  const ok = await call("POST", `/admin/payments/${res.data.paymentId}/settle`, {
    milestoneId: mId, action: "refunded", reference: "cf_refund_123", note: "Refunded in Cashfree", adminName: "Ops",
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.data[0].settlement.action, "refunded");
  assert.equal(ok.data.data[0].settlement.reference, "cf_refund_123");
  const again = await call("POST", `/admin/payments/${res.data.paymentId}/settle`, { milestoneId: mId, action: "no_action", note: "second try" });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "ALREADY_SETTLED");

  const open = await call("GET", `/admin/payments/needs-settlement`);
  assert.ok(!open.data.data.some((r) => r.paymentId === res.data.paymentId), "settled rows leave the open list");
  const settled = await call("GET", `/admin/payments/needs-settlement?status=settled`);
  assert.ok(settled.data.data.some((r) => r.paymentId === res.data.paymentId));
  const bogus = await call("GET", `/admin/payments/needs-settlement?status=nope`);
  assert.equal(bogus.status, 400);

  // Money untouched by settling.
  assert.equal((await Booking.findById(b._id)).totalReceived, 18000);
});

test("settlement: a single-instalment payment landing on an already-paid instalment is flagged once", async () => {
  const { customer, auth } = await customerToken();
  const a = await makeBooking(customer);
  const res = await call("POST", `/customer/payments/milestone`, ref(a, "Payment 2"), auth);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  await Booking.updateOne(
    { _id: a._id, "paymentMilestones._id": milestone(a, "Payment 2")._id },
    { $set: { "paymentMilestones.$.status": "Received", totalReceived: 18000 } }
  );
  orders.get(res.data.cfOrderId).status = "PAID";
  await signedWebhook(res.data.cfOrderId);
  await signedWebhook(res.data.cfOrderId);

  assert.equal((await Booking.findById(a._id)).totalReceived, 18000, "not credited twice");
  const p = await Payment.findById(res.data.paymentId).lean();
  assert.equal(p.applyOutcome, "already_paid");
  const list = await call("GET", `/admin/payments/needs-settlement`);
  const rows = list.data.data.filter((r) => r.paymentId === res.data.paymentId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 8000);
  const ok = await call("POST", `/admin/payments/${res.data.paymentId}/settle`, { action: "credited_manually", note: "Moved to the final payment" });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const again = await call("POST", `/admin/payments/${res.data.paymentId}/settle`, { action: "refunded", note: "again" });
  assert.equal(again.data.code, "ALREADY_SETTLED");
});
