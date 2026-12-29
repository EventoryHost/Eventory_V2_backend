/**
 * Admin adds a package to a customer's cart — integration tests.
 *
 *   node --test --test-timeout=240000 test/admin-cart.test.mjs
 *
 * Real Express app against a THROWAWAY database (eventory_eventgroup_test_<ts>),
 * dropped afterwards.
 */
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

process.env.SLACK_HELP_WEBHOOK_URL = "";
process.env.SLACK_CHAT_WEBHOOK_URL = "";
process.env.SLACK_BOT_TOKEN = "";
process.env.WHATSAPP_NOTIFICATIONS_ENABLED = "false";
process.env.WHATSAPP_DRY_RUN = "true";
process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = "";
process.env.ADMIN_AUTH_MODE = "off";

const DB = `eventory_eventgroup_test_${Date.now()}_${process.pid}`;
await mongoose.connect(process.env.MONGO_URI, { dbName: DB });
assert.equal(mongoose.connection.db.databaseName, DB, "refusing to run outside the throwaway database");

const { default: app } = await import("../src/app.js");
const { default: Customer } = await import("../src/models/Customer.js");
const { default: Cart } = await import("../src/models/Cart.js");
const { default: CartItem } = await import("../src/models/CartItem.js");

const DATE = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
const packageId = new mongoose.Types.ObjectId();
const draftId = new mongoose.Types.ObjectId();

let server;
let BASE;
before(async () => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  BASE = `http://127.0.0.1:${server.address().port}/api`;

  const db = mongoose.connection.db;
  await db.collection(mongoose.model("Vendor").collection.name).insertOne({
    id: "VENCART1",
    businessName: "Registered Name Pvt Ltd",
    pocName: "Asha",
    phone: "+919000000001",
    vendorType: "Decorator",
    verification: { completionPercent: 100 },
    serviceAreas: [{ area: "Noida", sublocalities: [] }, { area: "Gurugram", sublocalities: ["Golf Course Road"] }],
  });
  const pkg = {
    vendorId: "VENCART1",
    vendorType: "Decorator",
    variantType: "Premium",
    step1_eventAndCrew: { packageName: "Floral Mandap", eventCategories: ["Wedding"], capacity: { minGuests: 10, maxGuests: 200 } },
    step2_productsAndPricing: { setups: [{ price: 50000 }] },
    step3_policiesAndCharges: {},
    bookingSettings: { paymentType: "Token", token: { tokenType: "Percentage", value: 20 } },
  };
  await db.collection(mongoose.model("Package").collection.name).insertMany([
    { ...pkg, _id: packageId, packageStatus: "Live" },
    { ...pkg, _id: draftId, packageStatus: "Draft" },
  ]);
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

const call = async (method, path, body, headers = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};
const input = (over = {}) => ({
  customer: { name: "Riya", phone: "98765 43210" },
  packageId: String(packageId),
  eventType: "Wedding",
  date: DATE,
  timeSlot: "09:00 - 12:00",
  location: "Sector 18, Noida 201301",
  selectedAddOns: [{ addOnId: "addon-0", name: "Fog entry", price: 2000, quantity: 2 }],
  ...over,
});
const asCustomer = (customer) => ({
  Authorization: `Bearer ${jwt.sign({ id: customer.id, role: "customer" }, process.env.JWT_SECRET, { expiresIn: "1h" })}`,
});

test("a rejected add leaves no account or cart behind", async () => {
  assert.equal((await call("POST", "/admin/carts/items", input({ packageId: String(draftId) }))).status, 404, "not Live");
  assert.equal((await call("POST", "/admin/carts/items", input({ guests: 5000 }))).status, 400, "over capacity");
  assert.equal((await call("POST", "/admin/carts/items", input({ timeSlot: "09:30 - 10:30" }))).status, 400, "slot not offered");
  assert.equal((await call("POST", "/admin/carts/items", input({ date: "2020-01-01" }))).status, 400, "past date");
  assert.equal((await call("POST", "/admin/carts/items", input({ location: "" }))).status, 400, "no location");
  assert.equal((await call("POST", "/admin/carts/items", input({ customer: { name: "R", phone: "123" } }))).status, 400, "bad phone");
  for (const location of ["Indiranagar, Bengaluru 560038", "Karol Bagh, Delhi 110005", "Sector 18", "Gurugram"]) {
    assert.equal((await call("POST", "/admin/carts/items", input({ location }))).status, 400, `not served: ${location}`);
  }
  assert.equal(await Customer.countDocuments(), 0);
  assert.equal(await Cart.countDocuments(), 0);
});

test("the package shows in the customer's own cart, at the price reported to the admin", async () => {
  const added = await call("POST", "/admin/carts/items", input());
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const { data } = added.data;
  assert.equal(data.customer.phone, "+919876543210");
  assert.equal(data.package.name, "Floral Mandap");
  assert.equal(data.cartItemCount, 1);
  assert.ok(!JSON.stringify(data).includes("Registered Name"));

  const customer = await Customer.findOne({ phone: "+919876543210" });
  const cart = await call("GET", "/customer/cart", undefined, asCustomer(customer));
  assert.equal(cart.data.itemCount, 1);
  const line = cart.data.vendors[0].items[0];
  assert.equal(line._id, String(data.itemId));
  assert.equal(line.eventDetails.date.slice(0, 10), DATE);
  assert.notEqual(line.availability.overall, false);

  const { quote } = (await call("GET", "/customer/cart/quote", undefined, asCustomer(customer))).data;
  assert.ok(data.price.total >= 54000);
  assert.equal(data.price.total, quote.grandTotal);
  assert.equal(data.price.token, quote.tokenAmountTotal);
});

test("a second add reuses the account and cart", async () => {
  const again = await call("POST", "/admin/carts/items", input({ customer: { name: "Someone else", phone: "+91 9876543210" } }));
  assert.equal(again.status, 201);
  assert.equal(again.data.data.cartItemCount, 2);
  assert.equal(again.data.data.customer.name, "Riya", "the account's own name is kept");
  assert.equal(await Customer.countDocuments(), 1);
  assert.equal(await Cart.countDocuments(), 1);
});

test("a deactivated customer is refused", async () => {
  await Customer.updateOne({ phone: "+919876543210" }, { isDeactivated: true });
  assert.equal((await call("POST", "/admin/carts/items", input())).status, 409);
  assert.equal(await CartItem.countDocuments(), 2);
  await Customer.updateOne({ phone: "+919876543210" }, { isDeactivated: false });
});

test("the customer's own add to cart still works, for a guest too", async () => {
  const guest = await call("POST", "/customer/cart/items", { packageId: String(packageId) });
  assert.equal(guest.status, 201);
  assert.ok(guest.data.guestCartId);
  assert.equal(guest.data.itemCount, 1);
  assert.equal((await call("POST", "/customer/cart/items", { packageId: String(draftId) })).data.status, "FAILED");
});

test("serviceability lists the vendor's areas and agrees with the add", async () => {
  const check = async (location) =>
    (await call("GET", `/admin/carts/serviceability?packageId=${packageId}&location=${encodeURIComponent(location)}`)).data.data;
  const none = await check("");
  assert.equal(none.check, null);
  assert.deepEqual(none.areas.map((a) => a.area), ["Noida", "Gurgaon"]);
  assert.equal((await check("Flat 4, Sector 18, Noida 201301")).check.serviceable, true);
  assert.equal((await check("Golf Course Road, Gurugram")).check.serviceable, true, "an area of theirs, no pincode");
  assert.equal((await check("Karol Bagh, 110005")).check.reason, "VENDOR_DOES_NOT_SERVE_AREA");
  assert.equal((await check("Bengaluru 560038")).check.reason, "OUTSIDE_SERVICE_REGION");
  assert.equal((await check("Noida Extension")).check.reason, "PINCODE_REQUIRED");
});

test("history keeps every add, and says what became of it", async () => {
  const history = async (qs = "") => (await call("GET", `/admin/carts/history?${qs}`)).data;
  const customer = await Customer.findOne({ phone: "+919876543210" });
  const auth = asCustomer(customer);

  let res = await history();
  assert.equal(res.pagination.total, 2, "guest adds are not listed");
  const [latest, first] = res.data;
  assert.equal(latest.addedBy, "Admin");
  assert.equal(latest.customer.phone, "+919876543210");
  assert.equal(latest.vendor.businessName, "Registered Name Pvt Ltd");
  assert.equal(latest.subtotal, 54000);
  assert.equal(latest.inCart, true);
  assert.equal(latest.bookingId, null);

  await call("DELETE", `/customer/cart/items/${first.cartItemId}`, undefined, auth);
  res = await history();
  assert.equal(res.pagination.total, 2);
  assert.deepEqual(res.data.map((r) => r.inCart), [true, false]);

  await mongoose.connection.db.collection(mongoose.model("Booking").collection.name).insertOne({
    bookingId: "EVTTEST1", customerId: String(customer._id), packageId: String(packageId), createdAt: new Date(),
  });
  assert.equal((await history()).data[0].bookingId, "EVTTEST1");

  const guest = await call("POST", "/customer/cart/items", { packageId: String(packageId) });
  assert.equal((await call("POST", "/customer/cart/merge", { guestId: guest.data.guestCartId }, auth)).status, 200);
  assert.equal((await history("addedBy=Customer")).pagination.total, 1, "a guest's item counts once they log in");
  assert.equal((await history("addedBy=Admin")).pagination.total, 2);

  assert.equal((await history("search=riya")).pagination.total, 3);
  assert.equal((await history("search=nobody")).pagination.total, 0);
  assert.equal((await history("vendor=registered")).pagination.total, 3);
  assert.equal((await history(`dateFrom=${DATE}&dateTo=${DATE}`)).pagination.total, 2);
  assert.equal((await history("limit=1&page=3")).data.length, 1);
  assert.equal((await call("GET", "/admin/carts/history?dateFrom=nope")).status, 400);
});
