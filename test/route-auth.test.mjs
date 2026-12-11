/**
 * Admin and vendor route authentication — integration tests.
 *
 *   node --test test/route-auth.test.mjs
 *
 * Real Express app against a THROWAWAY database (eventory_eventgroup_test_<ts>),
 * dropped afterwards. ADMIN_AUTH_MODE / VENDOR_AUTH_MODE are read per request,
 * so each test sets the mode it exercises.
 */
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

const DB = `eventory_eventgroup_test_${Date.now()}`;
assert.match(DB, /^eventory_eventgroup_test_\d+$/);
await mongoose.connect(process.env.MONGO_URI, { dbName: DB });
assert.equal(mongoose.connection.db.databaseName, DB, "refusing to run outside the throwaway database");

const { default: app } = await import("../src/app.js");
const { default: Booking } = await import("../src/models/Booking.js");

let server;
let BASE;
before(async () => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  BASE = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => {
  delete process.env.ADMIN_AUTH_MODE;
  delete process.env.VENDOR_AUTH_MODE;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  if (mongoose.connection.db.databaseName === DB) {
    for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
      await mongoose.connection.db.dropCollection(name).catch(() => mongoose.connection.db.collection(name).deleteMany({}));
    }
  }
  await mongoose.disconnect();
});

const call = async (method, path, headers = {}, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};
const bearer = (claims, secret = process.env.JWT_SECRET, opts = {}) => ({ Authorization: `Bearer ${jwt.sign(claims, secret, opts)}` });
// The V1 admin portal's tokens (Eventory-backend emadminController): no expiry.
const rmadmin = bearer({ em_id: "EM1", user_name: "priya", contact_name: "Priya Sharma", role: "rmadmin" });
const sales = bearer({ sales_ex_id: "S1", user_name: "sam", role: "sales_admin" });
const business = bearer({ business_admin_id: "B1", user_name: "ops", role: "business" });
const vendor = (id) => bearer({ id }, undefined, { expiresIn: "1h" });
const customer = bearer({ id: "c1", role: "customer" }, undefined, { expiresIn: "1h" });

const ADMIN_URL = "/admin/payments/needs-settlement";

test("admin, report mode (default): nothing is refused, so the portal keeps working", async () => {
  delete process.env.ADMIN_AUTH_MODE;
  assert.equal((await call("GET", ADMIN_URL)).status, 200);
  assert.equal((await call("GET", ADMIN_URL, vendor("VEN1"))).status, 200);
});

test("admin, enforce: only admin credentials get in", async () => {
  process.env.ADMIN_AUTH_MODE = "enforce";
  try {
    assert.equal((await call("GET", ADMIN_URL)).status, 401, "no credential");
    assert.equal((await call("GET", ADMIN_URL, vendor("VEN1"))).status, 401, "vendor token");
    assert.equal((await call("GET", ADMIN_URL, customer)).status, 401, "customer token");
    assert.equal((await call("GET", ADMIN_URL, bearer({ em_id: "EM1", role: "rmadmin" }, "wrong-secret"))).status, 401, "forged");
    assert.equal((await call("GET", ADMIN_URL, bearer({ role: "rmadmin" }))).status, 401, "no admin id");
    assert.equal((await call("GET", ADMIN_URL, { Authorization: "Bearer garbage" })).status, 401);
    for (const h of [rmadmin, sales, business]) assert.equal((await call("GET", ADMIN_URL, h)).status, 200);
    // Other admin routers are covered too.
    assert.equal((await call("GET", "/admin/bookings/extra-charges")).status, 401);
    assert.equal((await call("GET", "/admin/bookings/extra-charges", rmadmin)).status, 200);
    assert.equal((await call("GET", "/admin/payouts")).status, 401);
    // Non-admin routes are untouched.
    assert.equal((await call("GET", "/health")).status, 200);
  } finally {
    delete process.env.ADMIN_AUTH_MODE;
  }
});

test("admin, enforce: X-Admin-Key works only with a long configured key", async () => {
  process.env.ADMIN_AUTH_MODE = "enforce";
  const saved = process.env.ADMIN_API_KEY;
  try {
    process.env.ADMIN_API_KEY = "k".repeat(40);
    assert.equal((await call("GET", ADMIN_URL, { "X-Admin-Key": "k".repeat(40) })).status, 200);
    assert.equal((await call("GET", ADMIN_URL, { "X-Admin-Key": "k".repeat(39) })).status, 401);
    process.env.ADMIN_API_KEY = "short";
    assert.equal((await call("GET", ADMIN_URL, { "X-Admin-Key": "short" })).status, 401, "a weak key is never accepted");
    delete process.env.ADMIN_API_KEY;
    assert.equal((await call("GET", ADMIN_URL, { "X-Admin-Key": "" })).status, 401);
  } finally {
    if (saved === undefined) delete process.env.ADMIN_API_KEY; else process.env.ADMIN_API_KEY = saved;
    delete process.env.ADMIN_AUTH_MODE;
  }
});

test("admin, off: no checks", async () => {
  process.env.ADMIN_AUTH_MODE = "off";
  try {
    assert.equal((await call("GET", ADMIN_URL)).status, 200);
  } finally {
    delete process.env.ADMIN_AUTH_MODE;
  }
});

const makeBooking = (vendorId) =>
  Booking.create({
    bookingId: `EVTAUTH${Date.now()}${Math.floor(Math.random() * 1e4)}`,
    vendorId,
    packageId: new mongoose.Types.ObjectId().toString(),
    customerId: new mongoose.Types.ObjectId().toString(),
    customer: { name: "T", phone: "+919000000000" },
    eventType: "Birthday",
    eventDate: new Date(Date.now() + 10 * 86400000),
    status: "NewBooking",
    paymentType: "AdvancePaid",
    packageSnapshot: { name: "P" },
    totalAmount: 1000,
    totalReceived: 0,
  });

test("vendor booking routes, enforce: own booking only", async () => {
  process.env.VENDOR_AUTH_MODE = "enforce";
  try {
    const b = await makeBooking("VENAUTH1");
    assert.equal((await call("GET", `/bookings/${b.bookingId}`)).status, 401, "no token");
    assert.equal((await call("GET", `/bookings/${b.bookingId}`, customer)).status, 401, "customer token");
    assert.equal((await call("GET", `/bookings/${b.bookingId}`, vendor("VENAUTH2"))).status, 403, "another vendor");
    assert.equal((await call("GET", `/bookings/${b.bookingId}`, vendor("VENAUTH1"))).status, 200);
    assert.equal((await call("PUT", `/bookings/${b.bookingId}/seen`, vendor("VENAUTH2"))).status, 403);
    assert.equal((await call("PUT", `/bookings/${b.bookingId}/decline`, vendor("VENAUTH2"), { reason: "x" })).status, 403);
    assert.equal((await Booking.findById(b._id)).status, "NewBooking", "the refused call changed nothing");
    assert.equal((await call("POST", `/bookings/${b.bookingId}/event-day/check-in`, {})).status, 401);

    assert.equal((await call("GET", `/bookings/vendor/VENAUTH1`)).status, 401);
    assert.equal((await call("GET", `/bookings/vendor/VENAUTH1`, vendor("VENAUTH2"))).status, 403);
    assert.equal((await call("GET", `/bookings/vendor/VENAUTH1`, vendor("VENAUTH1"))).status, 200);
    assert.equal((await call("GET", `/bookings/EVTNOPE`, vendor("VENAUTH1"))).status, 404, "an unknown booking keeps its 404");
  } finally {
    delete process.env.VENDOR_AUTH_MODE;
  }
});

test("vendor booking routes, report mode (default): logged, never refused", async () => {
  delete process.env.VENDOR_AUTH_MODE;
  const b = await makeBooking("VENAUTH3");
  assert.equal((await call("GET", `/bookings/${b.bookingId}`)).status, 200);
  assert.equal((await call("GET", `/bookings/${b.bookingId}`, vendor("VENAUTH9"))).status, 200);
  assert.equal((await call("GET", `/bookings/vendor/VENAUTH3`)).status, 200);
});
