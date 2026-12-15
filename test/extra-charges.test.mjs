/**
 * Event-day extra charges — integration tests.
 *
 *   node --test --test-timeout=240000 test/extra-charges.test.mjs
 *
 * Boots the real Express app against a THROWAWAY database on the MONGO_URI
 * cluster (eventory_eventgroup_test_<timestamp>), exercises the HTTP API end
 * to end, and drops it afterwards. Nothing touches dev/prod data. Cashfree
 * is faked; Slack, WhatsApp and push are switched off before the app loads.
 *
 * The money rule under test: a charge changes nothing until it is
 * approved; approving adds exactly its total to the booking and one
 * milestone of exactly that total; removing an unpaid one takes exactly
 * that back out; Pending charges block the payment that settles a package;
 * OnHold / Removed / Withdrawn are never payable.
 */
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import crypto from "crypto";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

// Nothing leaves this machine.
process.env.SLACK_HELP_WEBHOOK_URL = "";
process.env.SLACK_CHAT_WEBHOOK_URL = "";
process.env.SLACK_BOT_TOKEN = "";
process.env.WHATSAPP_NOTIFICATIONS_ENABLED = "false";
process.env.WHATSAPP_DRY_RUN = "true";
process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = "";
process.env.CONVENIENCE_FEE_DISABLED = process.env.CONVENIENCE_FEE_DISABLED ?? "true";
process.env.CASHFREE_CLIENT_SECRET_PG = "test-webhook-secret";
process.env.CASHFREE_CLIENT_ID_PG = process.env.CASHFREE_CLIENT_ID_PG || "test-client";
// The new extra-charge routes enforce the vendor token regardless of this.
process.env.VENDOR_AUTH_MODE = "off";

const DB = `eventory_eventgroup_test_${Date.now()}`;
assert.match(DB, /^eventory_eventgroup_test_\d+$/);
await mongoose.connect(process.env.MONGO_URI, { dbName: DB });
assert.equal(mongoose.connection.db.databaseName, DB, "refusing to run outside the throwaway database");

const { default: app } = await import("../src/app.js");
const { default: cashfree } = await import("../src/config/cashfree.js");
const { default: Booking } = await import("../src/models/Booking.js");
const { default: Customer } = await import("../src/models/Customer.js");
const { default: VendorNotification } = await import("../src/models/VendorNotification.js");
const { default: ChatEnquiry } = await import("../src/models/ChatEnquiry.js");
const { buildPricingBreakdown } = await import("../src/utils/pricingBreakdown.js");

const orders = new Map();
cashfree.PGCreateOrder = async (body) => {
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
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};

let seq = 0;
const customerToken = async () => {
  const phone = `96${String(Date.now() % 1e5).padStart(5, "0")}${String(++seq).padStart(3, "0")}`;
  const customer = await Customer.create({ name: "Asha Rao", phone, isPhoneVerified: true });
  const token = jwt.sign({ id: customer.id, role: "customer" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  return { customer, auth: { Authorization: `Bearer ${token}` } };
};
const vendorAuth = (vendorRef) => ({ Authorization: `Bearer ${jwt.sign({ id: vendorRef }, process.env.JWT_SECRET, { expiresIn: "1h" })}` });

const DAY = 24 * 3600 * 1000;
const r2 = (n) => Math.round(n * 100) / 100;

/**
 * A confirmed booking whose event is today (IST) unless `dayOffset` moves
 * it. Priced like a real one: base 25,424 + 18% GST = 30,000.32 →
 * totalAmount 30,000 (checkout's charged figure), token 10,000 paid, then
 * Payment 2 (8,000, overdue) and Final (12,000, on the event day).
 */
const makeBooking = async (customer, { dayOffset = 0, ...over } = {}) => {
  const n = ++seq;
  const vendorRef = `VENT${Date.now()}${n}`;
  const eventDate = new Date(Date.now() + dayOffset * DAY);
  const booking = await Booking.create({
    bookingId: `EVTXC${Date.now()}${n}`,
    vendorId: vendorRef,
    packageId: new mongoose.Types.ObjectId().toString(),
    customerId: String(customer._id),
    customer: { name: customer.name, phone: `+91${customer.phone}` },
    eventType: "Birthday",
    eventDate,
    startTime: null,
    endTime: null,
    status: "Confirmed",
    paymentType: "AdvancePaid",
    packageSnapshot: { name: `Decor ${n}` },
    pricing: { basePrice: 25424, taxRatePct: 18 },
    totalAmount: 30000,
    totalReceived: 10000,
    paymentMilestones: [
      { title: "Booking token", amount: 10000, status: "Received", receivedDate: new Date() },
      { title: "Payment 2", amount: 8000, status: "PaymentDue", dueDate: new Date(Date.now() - 10 * DAY) },
      { title: "Final payment", amount: 12000, status: "Pending", dueDate: eventDate },
    ],
    ...over,
  });
  return { booking, vendorRef, vendor: vendorAuth(vendorRef) };
};

const reload = (booking) => Booking.findById(booking._id);
const sumMilestones = (b) => r2(b.paymentMilestones.reduce((s, m) => s + m.amount, 0));

const raise = (bookingId, vendor, body = {}) =>
  call("POST", `/bookings/${bookingId}/extra-charges`, {
    title: "Extra balloon photo wall",
    reason: "You asked for a balloon wall near the stage for photos.",
    amount: 2400,
    proofPhotos: ["https://cdn.example.com/proof/wall.jpg"],
    ...body,
  }, vendor);

const approve = (bookingId, chargeId, auth, expectedTotal) =>
  call("POST", `/customer/bookings/${bookingId}/extra-charges/${chargeId}/approve`, { expectedTotal }, auth);

const signedWebhook = async (cfOrderId) => {
  const raw = JSON.stringify({ type: "PAYMENT_SUCCESS_WEBHOOK", data: { order: { order_id: cfOrderId }, payment: { payment_status: "SUCCESS" } } });
  const timestamp = String(Date.now());
  const signature = crypto.createHmac("sha256", process.env.CASHFREE_CLIENT_SECRET_PG).update(timestamp + raw).digest("base64");
  const res = await fetch(`${BASE}/customer/payments/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-webhook-timestamp": timestamp, "x-webhook-signature": signature },
    body: raw,
  });
  return res.status;
};

// ── vendor: raise / withdraw ──────────────────────────────────────────────
test("raise: needs the booking's own vendor token, always", async () => {
  const { customer } = await customerToken();
  const { booking } = await makeBooking(customer);
  const other = await makeBooking(customer);

  assert.equal((await raise(booking.bookingId, {})).status, 401);
  assert.equal((await raise(booking.bookingId, { Authorization: "Bearer nonsense" })).status, 401);
  assert.equal((await raise(booking.bookingId, other.vendor)).status, 403);
  const customerAuth = (await customerToken()).auth;
  assert.equal((await raise(booking.bookingId, customerAuth)).status, 401, "a customer token is not a vendor token");
  assert.equal((await reload(booking)).extraCharges.length, 0);
});

test("raise: GST is added at the booking's rate; nothing about the money moves yet", async () => {
  const { customer } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const res = await raise(booking.bookingId, vendor);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const c = res.data.charge;
  assert.equal(c.status, "Pending");
  assert.equal(c.amount, 2400);
  assert.equal(c.taxRatePct, 18);
  assert.equal(c.tax, 432);
  assert.equal(c.total, 2832);
  assert.equal(c.raisedBy.kind, "Vendor");
  assert.equal(c.history.length, 1);
  assert.equal(c.history[0].action, "raised");

  const fresh = await reload(booking);
  assert.equal(fresh.totalAmount, 30000);
  assert.equal(fresh.pricing.additionalCharges, 0);
  assert.equal(fresh.paymentMilestones.length, 3);
  assert.equal(sumMilestones(fresh), 30000);
});

test("raise: tax on the subtotal, exact to the paisa; inclusive GST adds nothing", async () => {
  const { customer } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const odd = await raise(booking.bookingId, vendor, { amount: 999.99 });
  assert.equal(odd.status, 201);
  const fresh = await reload(booking);
  const before = buildPricingBreakdown(fresh.toObject()).finalAmount;
  const after = buildPricingBreakdown({ ...fresh.toObject(), pricing: { ...fresh.pricing.toObject(), additionalCharges: 999.99 } }).finalAmount;
  assert.equal(odd.data.charge.total, r2(after - before));
  assert.equal(r2(odd.data.charge.amount + odd.data.charge.tax), odd.data.charge.total);

  const incl = await makeBooking(customer, {
    pricing: { basePrice: 30000, taxRatePct: 18 },
    packageSnapshot: { name: "Inclusive decor", gstRatePercent: 18, gstInclusive: true },
  });
  const res = await raise(incl.booking.bookingId, incl.vendor, { amount: 1500 });
  assert.equal(res.status, 201);
  assert.equal(res.data.charge.tax, 0);
  assert.equal(res.data.charge.total, 1500);
  assert.equal(res.data.charge.taxIncluded, true);
});

test("raise: validation and the event-day window", async () => {
  const { customer } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  for (const bad of [
    { amount: 0 },
    { amount: -5 },
    { amount: 10.555 },
    { amount: 600000 },
    { title: "" },
    { proofPhotos: ["http://insecure.example.com/a.jpg"] },
    { proofPhotos: Array(6).fill("https://cdn.example.com/a.jpg") },
  ]) {
    const res = await raise(booking.bookingId, vendor, bad);
    assert.equal(res.status, 400, `${JSON.stringify(bad)} → ${res.status}`);
  }
  const early = await makeBooking(customer, { dayOffset: 3 });
  const tooEarly = await raise(early.booking.bookingId, early.vendor);
  assert.equal(tooEarly.status, 409);
  assert.equal(tooEarly.data.code, "CHARGE_WINDOW");
  const late = await makeBooking(customer, { dayOffset: -4 });
  const tooLate = await raise(late.booking.bookingId, late.vendor);
  assert.equal(tooLate.status, 409);
  assert.equal(tooLate.data.code, "CHARGE_WINDOW");
  // 1 day after: still inside the 48 hours.
  const recent = await makeBooking(customer, { dayOffset: -1 });
  assert.equal((await raise(recent.booking.bookingId, recent.vendor)).status, 201);
  const pending = await makeBooking(customer, { status: "NewBooking" });
  assert.equal((await raise(pending.booking.bookingId, pending.vendor)).status, 400);
});

test("withdraw: Pending → Withdrawn; an approved charge can't be withdrawn", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const a = (await raise(booking.bookingId, vendor)).data.charge;
  const b = (await raise(booking.bookingId, vendor, { title: "Extra arch", amount: 1000 })).data.charge;
  const w = await call("DELETE", `/bookings/${booking.bookingId}/extra-charges/${a._id}`, { note: "Added by mistake" }, vendor);
  assert.equal(w.status, 200);
  assert.equal(w.data.charge.status, "Withdrawn");
  assert.equal((await call("DELETE", `/bookings/${booking.bookingId}/extra-charges/${a._id}`, {}, vendor)).status, 409);
  assert.equal((await approve(booking.bookingId, b._id, auth, 1180)).status, 200);
  const late = await call("DELETE", `/bookings/${booking.bookingId}/extra-charges/${b._id}`, {}, vendor);
  assert.equal(late.status, 409);
  assert.equal(late.data.code, "CHARGE_NOT_OPEN");
  // A withdrawn charge can't be approved either.
  assert.equal((await approve(booking.bookingId, a._id, auth, 2832)).status, 409);
});

// ── customer: see / approve ───────────────────────────────────────────────
test("customer view: the charge without its audit trail or admin notes", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  await raise(booking.bookingId, vendor);
  const res = await call("GET", `/customer/bookings/${booking.bookingId}/group`, undefined, auth);
  assert.equal(res.status, 200);
  const detail = res.data.bookings?.find((d) => d.booking.bookingId === booking.bookingId) ?? res.data.bookings?.[0];
  const charges = detail.booking.extraCharges;
  assert.equal(charges.length, 1);
  assert.equal(charges[0].total, 2832);
  assert.equal(charges[0].status, "Pending");
  assert.equal(charges[0].raisedBy, "Vendor");
  assert.equal(charges[0].paid, false);
  assert.equal(charges[0].history, undefined);
  assert.equal(charges[0].decisionNote, undefined);
});

test("approve: refuses a stale total, then adds exactly the charge to the total and the plan", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const c = (await raise(booking.bookingId, vendor)).data.charge;

  const stale = await approve(booking.bookingId, c._id, auth, 2400);
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, "AMOUNT_CHANGED");
  assert.equal(stale.data.total, 2832);
  let fresh = await reload(booking);
  assert.equal(fresh.totalAmount, 30000, "a refused approval changes nothing");
  assert.equal(fresh.extraCharges[0].status, "Pending");

  const ok = await approve(booking.bookingId, c._id, auth, 2832);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.charge.status, "Approved");
  fresh = await reload(booking);
  assert.equal(fresh.totalAmount, 32832);
  assert.equal(fresh.pricing.additionalCharges, 2400);
  const m = fresh.paymentMilestones.id(fresh.extraCharges[0].milestoneId);
  assert.equal(m.amount, 2832);
  assert.equal(m.status, "Pending");
  assert.equal(String(m.extraChargeId), String(c._id));
  assert.equal(m.title, "Extra: Extra balloon photo wall");
  assert.equal(sumMilestones(fresh), 32832, "the plan still adds up to the total");
  // The breakdown the vendor app and the customer see moves by the same figure.
  const breakdownBefore = buildPricingBreakdown({ ...fresh.toObject(), pricing: { ...fresh.pricing.toObject(), additionalCharges: 0 } }).finalAmount;
  assert.equal(r2(buildPricingBreakdown(fresh.toObject()).finalAmount - breakdownBefore), 2832);
  const trail = fresh.extraCharges[0].history.map((h) => h.action);
  assert.deepEqual(trail, ["raised", "approved"]);
  assert.equal(fresh.extraCharges[0].decidedBy.kind, "Customer");

  const again = await approve(booking.bookingId, c._id, auth, 2832);
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "CHARGE_NOT_OPEN");

  const note = await VendorNotification.findOne({ vendorId: booking.vendorId, type: "payments.extraChargeApproved" }).lean();
  assert.ok(note, "the vendor is told");
  assert.match(note.title, /approved "Extra balloon photo wall"/);
});

test("approve: two at once — exactly one goes through, the money moves once", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const c = (await raise(booking.bookingId, vendor)).data.charge;
  const results = await Promise.all([1, 2, 3].map(() => approve(booking.bookingId, c._id, auth, 2832)));
  assert.equal(results.filter((r) => r.status === 200).length, 1, results.map((r) => `${r.status} ${r.data.code}`).join(", "));
  const fresh = await reload(booking);
  assert.equal(fresh.totalAmount, 32832);
  assert.equal(fresh.paymentMilestones.filter((m) => m.extraChargeId).length, 1);
});

test("approve: another customer's booking is not found", async () => {
  const { customer } = await customerToken();
  const stranger = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const c = (await raise(booking.bookingId, vendor)).data.charge;
  assert.equal((await approve(booking.bookingId, c._id, stranger.auth, 2832)).status, 404);
  assert.equal((await approve(booking.bookingId, c._id, {}, 2832)).status, 401);
});

// ── the final-payment gate ────────────────────────────────────────────────
test("gate: a Pending charge blocks the payment that settles the package, nothing else", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const pay = (milestones) =>
    call("POST", "/customer/payments/event-milestones", { bookingId: booking.bookingId, milestones }, auth);
  const [p2, final] = booking.paymentMilestones.slice(1).map((m) => ({ bookingId: booking.bookingId, milestoneId: String(m._id) }));
  const c = (await raise(booking.bookingId, vendor)).data.charge;

  const blocked = await pay([p2, final]);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "CHARGES_PENDING");
  assert.equal(blocked.data.pendingCharges, 1);
  // An earlier instalment alone doesn't settle the package.
  assert.equal((await pay([p2])).status, 201);
  // The single-milestone route has the same gate once Payment 2 is paid.
  await Booking.updateOne({ _id: booking._id, "paymentMilestones._id": p2.milestoneId }, { $set: { "paymentMilestones.$.status": "Received" } });
  const single = await call("POST", "/customer/payments/milestone", { bookingId: booking.bookingId, milestoneId: final.milestoneId }, auth);
  assert.equal(single.status, 409);
  assert.equal(single.data.code, "CHARGES_PENDING");

  // Approved: the final and the charge go together.
  await approve(booking.bookingId, c._id, auth, 2832);
  const fresh = await reload(booking);
  const chargeMs = { bookingId: booking.bookingId, milestoneId: String(fresh.extraCharges[0].milestoneId) };
  const both = await pay([final, chargeMs]);
  assert.equal(both.status, 201, JSON.stringify(both.data));
  assert.equal(both.data.amount, 12000 + 2832);
});

test("gate: a Pending charge on another booking of the same event blocks too; an OnHold one doesn't", async () => {
  const { customer, auth } = await customerToken();
  const groupId = `GRP${Date.now()}`;
  const a = await makeBooking(customer, { eventGroupId: groupId });
  const b = await makeBooking(customer, { eventGroupId: groupId });
  const c = (await raise(b.booking.bookingId, b.vendor)).data.charge;
  const settleA = a.booking.paymentMilestones.slice(1).map((m) => ({ bookingId: a.booking.bookingId, milestoneId: String(m._id) }));
  const res = await call("POST", "/customer/payments/event-milestones", { bookingId: a.booking.bookingId, milestones: settleA }, auth);
  assert.equal(res.status, 409);
  assert.equal(res.data.code, "CHARGES_PENDING");

  await Booking.updateOne({ _id: b.booking._id, "extraCharges._id": c._id }, { $set: { "extraCharges.$.status": "OnHold" } });
  const ok = await call("POST", "/customer/payments/event-milestones", { bookingId: a.booking.bookingId, milestones: settleA }, auth);
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
});

// ── ask about it → on hold ────────────────────────────────────────────────
test("ask: a booking-help report with the charge puts it on hold with the ticket", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const c = (await raise(booking.bookingId, vendor)).data.charge;
  const ask = (extra = {}) =>
    call("POST", "/customer/chat/booking-help", {
      bookingRefs: [booking.bookingId],
      topic: "Ask about this charge",
      text: "The balloon wall was never discussed with me.",
      report: { issue: "charge", label: "I didn't agree to this", packageRef: booking.bookingId, extraChargeId: c._id, ...extra },
    }, auth);

  const res = await ask();
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.deepEqual(res.data.chargeHold, { held: true, status: "OnHold" });
  const fresh = await reload(booking);
  const held = fresh.extraCharges[0];
  assert.equal(held.status, "OnHold");
  assert.match(held.holdTicket, /^GRV/);
  assert.equal(held.milestoneId, null, "an OnHold charge is never payable");
  assert.equal(fresh.totalAmount, 30000);
  const enquiry = await ChatEnquiry.findOne({ ticket: held.holdTicket }).lean();
  assert.ok(enquiry.transcript.some((line) => /Charge: Extra balloon photo wall · ₹2,832/.test(line)));
  assert.equal(enquiry.report.extraChargeId, String(c._id));
  assert.ok(await VendorNotification.findOne({ vendorId: booking.vendorId, type: "payments.extraChargeOnHold" }).lean());

  // Asking again, or approving it now, is refused.
  const again = await ask();
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "CHARGE_NOT_OPEN");
  assert.equal((await approve(booking.bookingId, c._id, auth, 2832)).status, 409);
  // A charge id that isn't on the booking.
  assert.equal((await ask({ extraChargeId: new mongoose.Types.ObjectId().toString() })).status, 404);
});

// ── admin ─────────────────────────────────────────────────────────────────
test("admin: queue, approve a held charge with a note, remove an approved unpaid one exactly", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const held = (await raise(booking.bookingId, vendor)).data.charge;
  await Booking.updateOne({ _id: booking._id, "extraCharges._id": held._id }, { $set: { "extraCharges.$.status": "OnHold", "extraCharges.$.holdTicket": "GRVTEST" } });
  const pending = (await raise(booking.bookingId, vendor, { title: "Extra live counter", amount: 3500 })).data.charge;

  const queue = await call("GET", "/admin/bookings/extra-charges?limit=200");
  assert.equal(queue.status, 200);
  const mine = queue.data.data.filter((r) => r.bookingId === booking.bookingId);
  assert.deepEqual(mine.map((r) => r.charge.status).sort(), ["OnHold", "Pending"]);

  const noNote = await call("POST", `/admin/bookings/${booking.bookingId}/extra-charges/${held._id}/approve`, {});
  assert.equal(noNote.status, 400);
  const ok = await call("POST", `/admin/bookings/${booking.bookingId}/extra-charges/${held._id}/approve`, {
    note: "Customer confirmed on call with EM, 2:40 PM",
    adminName: "Priya (EM)",
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.charge.status, "Approved");
  assert.equal(ok.data.charge.decidedBy.kind, "Admin");
  assert.equal(ok.data.charge.decidedBy.name, "Priya (EM)");
  assert.equal(ok.data.charge.decisionNote, "Customer confirmed on call with EM, 2:40 PM");
  let fresh = await reload(booking);
  assert.equal(fresh.totalAmount, 32832);

  // The admin override can't cut additionalCharges below what's approved.
  const cut = await call("PUT", `/admin/bookings/${booking.bookingId}`, { pricing: { additionalCharges: 100 } });
  assert.equal(cut.status, 400);
  assert.equal((await reload(booking)).pricing.additionalCharges, 2400);

  const removed = await call("POST", `/admin/bookings/${booking.bookingId}/extra-charges/${held._id}/remove`, { note: "Vendor agreed to waive it" });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  fresh = await reload(booking);
  assert.equal(fresh.totalAmount, 30000, "exactly back to the package total");
  assert.equal(fresh.pricing.additionalCharges, 0);
  assert.equal(fresh.paymentMilestones.filter((m) => m.extraChargeId).length, 0);
  assert.equal(sumMilestones(fresh), 30000);
  assert.deepEqual(fresh.extraCharges.id(held._id).history.map((h) => h.action), ["raised", "approved", "removed"]);
  assert.ok(await VendorNotification.findOne({ vendorId: booking.vendorId, type: "payments.extraChargeRemoved" }).lean());

  // Removing a Pending one touches no money.
  const rp = await call("POST", `/admin/bookings/${booking.bookingId}/extra-charges/${pending._id}/remove`, { note: "Duplicate" });
  assert.equal(rp.status, 200);
  assert.equal((await reload(booking)).totalAmount, 30000);
  // Nothing left to remove.
  assert.equal((await call("POST", `/admin/bookings/${booking.bookingId}/extra-charges/${pending._id}/remove`, { note: "again" })).status, 409);
  void auth;
});

test("admin: raises for the vendor outside the window; can't complete while a charge is open", async () => {
  const { customer } = await customerToken();
  const { booking } = await makeBooking(customer, { dayOffset: -6 });
  const res = await call("POST", `/admin/bookings/${booking.bookingId}/extra-charges`, {
    title: "Extra hour of music",
    amount: 5000,
    note: "Vendor called it in",
    adminName: "Ops",
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.charge.raisedBy.kind, "Admin");
  assert.equal(res.data.charge.history[0].note, "Vendor called it in");
  await Booking.updateOne({ _id: booking._id }, { $set: { "paymentMilestones.$[].status": "Received" } });
  const complete = await call("PUT", `/admin/bookings/${booking.bookingId}/complete`, {});
  assert.equal(complete.status, 409);
  assert.equal(complete.data.code, "CHARGES_OPEN");
});

// ── paying an approved charge ─────────────────────────────────────────────
test("pay: an approved charge's milestone is credited once, and the charge reads paid", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const c = (await raise(booking.bookingId, vendor)).data.charge;
  await approve(booking.bookingId, c._id, auth, 2832);
  const msId = String((await reload(booking)).extraCharges[0].milestoneId);
  const order = await call("POST", "/customer/payments/event-milestones", {
    bookingId: booking.bookingId,
    milestones: [{ bookingId: booking.bookingId, milestoneId: msId }],
    expectedAmount: 2832,
  }, auth);
  assert.equal(order.status, 201, JSON.stringify(order.data));
  orders.get(order.data.cfOrderId).status = "PAID";
  assert.equal(await signedWebhook(order.data.cfOrderId), 200);
  assert.equal(await signedWebhook(order.data.cfOrderId), 200);

  const fresh = await reload(booking);
  const m = fresh.paymentMilestones.id(msId);
  assert.equal(m.status, "Received");
  assert.equal(fresh.totalReceived, 12832);
  assert.deepEqual(fresh.extraCharges[0].history.map((h) => h.action), ["raised", "approved", "paid"]);
  // A paid charge can't be removed — that's a refund.
  const rm = await call("POST", `/admin/bookings/${booking.bookingId}/extra-charges/${c._id}/remove`, { note: "try" });
  assert.equal(rm.status, 409);
  assert.equal(rm.data.code, "CHARGE_PAID");
  const detail = await call("GET", `/customer/bookings/${booking.bookingId}`, undefined, auth);
  assert.equal(detail.data.booking.extraCharges[0].paid, true);
});

// ── the vendor's other routes leave a charge's money alone ────────────────
test("vendor PUT: additionalCharges can't be edited; a new plan keeps the charge's milestone exactly", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const c = (await raise(booking.bookingId, vendor)).data.charge;
  await approve(booking.bookingId, c._id, auth, 2832);

  const edit = await call("PUT", `/bookings/${booking.bookingId}`, { pricing: { additionalCharges: 9999 } }, vendor);
  assert.equal(edit.status, 400);
  // Echoing the current value is fine.
  assert.equal((await call("PUT", `/bookings/${booking.bookingId}`, { pricing: { additionalCharges: 2400 } }, vendor)).status, 200);

  // The vendor app sends the whole plan back without ids, charge included.
  const plan = await call("PUT", `/bookings/${booking.bookingId}`, {
    paymentMilestones: [
      { title: "Booking token", amount: 10000, status: "Received" },
      { title: "Payment 2", amount: 6000, status: "Pending", dueDate: new Date(Date.now() - 10 * DAY).toISOString() },
      { title: "Final payment", amount: 14000, status: "Pending", dueDate: new Date().toISOString() },
      { title: "Extra: Extra balloon photo wall", amount: 2832, status: "Pending", dueDate: new Date().toISOString() },
    ],
  }, vendor);
  assert.equal(plan.status, 200, JSON.stringify(plan.data));
  let fresh = await reload(booking);
  const chargeMs = fresh.paymentMilestones.filter((m) => m.extraChargeId);
  assert.equal(chargeMs.length, 1, "kept once, not duplicated");
  assert.equal(String(chargeMs[0]._id), String(fresh.extraCharges[0].milestoneId), "same milestone, same id");
  assert.equal(chargeMs[0].amount, 2832);
  assert.equal(sumMilestones(fresh), 32832);

  // A discount (repricing) moves the final payment, never the charge.
  const disc = await call("PUT", `/bookings/${booking.bookingId}`, { pricing: { discountAmount: 1000 } }, vendor);
  assert.equal(disc.status, 200, JSON.stringify(disc.data));
  fresh = await reload(booking);
  assert.equal(fresh.paymentMilestones.find((m) => m.extraChargeId).amount, 2832);
  // The vendor's own plan is in whole rupees (the server allows a rupee per
  // milestone); the charge's milestone is exact.
  assert.ok(Math.abs(sumMilestones(fresh) - fresh.totalAmount) <= fresh.paymentMilestones.length, `${sumMilestones(fresh)} vs ${fresh.totalAmount}`);

  // The percentage re-split route leaves it out of the split.
  const split = await call("PUT", `/bookings/${booking.bookingId}/payment-milestones`, {
    milestones: [
      { title: "Payment 2", percentage: 50, dueDate: new Date(Date.now() + DAY).toISOString() },
      { title: "Final payment", percentage: 50, dueDate: new Date(Date.now() + 2 * DAY).toISOString() },
      { title: "Extra: Extra balloon photo wall", percentage: 10, dueDate: new Date(Date.now() + 2 * DAY).toISOString() },
    ],
  }, vendor);
  assert.equal(split.status, 200, JSON.stringify(split.data));
  fresh = await reload(booking);
  assert.equal(fresh.paymentMilestones.find((m) => m.extraChargeId).amount, 2832);
  assert.ok(Math.abs(sumMilestones(fresh) - fresh.totalAmount) <= 1, `${sumMilestones(fresh)} vs ${fresh.totalAmount}`);
});

test("race: an approval and a payment webhook landing together on one booking — both stick", async () => {
  const { customer, auth } = await customerToken();
  const runs = [];
  for (let i = 0; i < 4; i++) {
    const { booking, vendor } = await makeBooking(customer);
    const c = (await raise(booking.bookingId, vendor)).data.charge;
    const p2 = String(booking.paymentMilestones[1]._id);
    const order = await call("POST", "/customer/payments/event-milestones", {
      bookingId: booking.bookingId,
      milestones: [{ bookingId: booking.bookingId, milestoneId: p2 }],
    }, auth);
    assert.equal(order.status, 201);
    orders.get(order.data.cfOrderId).status = "PAID";
    runs.push({ booking, c, p2, cfOrderId: order.data.cfOrderId });
  }
  await Promise.all(runs.flatMap((r) => [approve(r.booking.bookingId, r.c._id, auth, 2832), signedWebhook(r.cfOrderId)]));
  for (const r of runs) {
    const fresh = await reload(r.booking);
    assert.equal(fresh.paymentMilestones.id(r.p2).status, "Received", "the payment is credited");
    assert.equal(fresh.totalReceived, 18000);
    assert.equal(fresh.extraCharges[0].status, "Approved", "the approval stuck");
    assert.equal(fresh.totalAmount, 32832);
    assert.equal(sumMilestones(fresh), 32832);
  }
});

test("race (forced): the webhook's first save loses to an approval — it reloads and credits, once", async () => {
  const { customer, auth } = await customerToken();
  const { booking, vendor } = await makeBooking(customer);
  const c = (await raise(booking.bookingId, vendor)).data.charge;
  const p2 = String(booking.paymentMilestones[1]._id);
  const order = await call("POST", "/customer/payments/event-milestones", {
    bookingId: booking.bookingId,
    milestones: [{ bookingId: booking.bookingId, milestoneId: p2 }],
  }, auth);
  orders.get(order.data.cfOrderId).status = "PAID";

  // The webhook read the booking just before the customer approved.
  const stale = await Booking.findById(booking._id);
  assert.equal((await approve(booking.bookingId, c._id, auth, 2832)).status, 200);
  const realFindById = Booking.findById;
  let handedStale = false;
  Booking.findById = function (id, ...rest) {
    if (!handedStale && String(id) === String(booking._id)) {
      handedStale = true;
      return Promise.resolve(stale);
    }
    return realFindById.call(this, id, ...rest);
  };
  try {
    assert.equal(await signedWebhook(order.data.cfOrderId), 200);
  } finally {
    Booking.findById = realFindById;
  }
  assert.ok(handedStale, "the stale copy was used");
  const fresh = await reload(booking);
  assert.equal(fresh.paymentMilestones.id(p2).status, "Received");
  assert.equal(fresh.paymentMilestones.filter((m) => String(m._id) === p2).length, 1);
  assert.equal(fresh.totalReceived, 18000, "credited once");
  assert.equal(fresh.extraCharges[0].status, "Approved");
  assert.equal(fresh.totalAmount, 32832);
  assert.equal(sumMilestones(fresh), 32832);
});
