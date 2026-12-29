import "dotenv/config";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

process.env.WHATSAPP_NOTIFICATIONS_ENABLED = "false";
const DB = `eventory_retention_test_${Date.now()}`;
await mongoose.connect(process.env.MONGO_URI, { dbName: DB });
assert.equal(mongoose.connection.db.databaseName, DB, "refusing to run outside the throwaway database");

const { default: Booking } = await import("../src/models/Booking.js");
const { default: VendorNotification } = await import("../src/models/VendorNotification.js");
const { runNotificationJobs } = await import("../src/services/notificationScheduler.js");
await VendorNotification.init();

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY);

after(async () => {
  if (mongoose.connection.db.databaseName === DB) {
    for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
      await mongoose.connection.db.dropCollection(name).catch(() => {});
    }
  }
  await mongoose.disconnect();
});

const makeBooking = (id, over) =>
  Booking.create({
    bookingId: id,
    vendorId: `VEN${id}`,
    packageId: new mongoose.Types.ObjectId().toString(),
    customer: { name: "Retention Test", phone: "+919000000001" },
    eventType: "Birthday",
    eventDate: daysAgo(-60),
    status: "Confirmed",
    confirmedAt: daysAgo(50),
    paymentType: "AdvancePaid",
    packageSnapshot: { name: "Stage" },
    pricing: { basePrice: 25000, taxRatePct: 0 },
    totalAmount: 30000,
    ...over,
  });

test("payments: one overdue under 30 days is chased, an older one is not chased again", async () => {
  await makeBooking("EVTRETPAY", {
    paymentMilestones: [
      { title: "Old payment", amount: 10000, status: "PaymentDue", dueDate: daysAgo(40) },
      { title: "Recent payment", amount: 20000, status: "PaymentDue", dueDate: daysAgo(10) },
    ],
  });
  await runNotificationJobs();
  await runNotificationJobs();
  const rows = await VendorNotification.find({ vendorId: "VENEVTRETPAY", type: "payments.overdue" }).lean();
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /Recent payment/);
});

test("day requests: one pending under 30 days is chased, an older one is not chased again", async () => {
  await makeBooking("EVTRETREQ", {
    dayRequests: [
      { text: "Old request", status: "Pending", addedAt: daysAgo(40) },
      { text: "Recent request", status: "Pending", addedAt: daysAgo(1) },
    ],
  });
  await runNotificationJobs();
  await runNotificationJobs();
  const rows = await VendorNotification.find({ vendorId: "VENEVTRETREQ", type: "eventDay.requestPending" }).lean();
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /Recent request/);
});

test("MongoDB deletes expired rows but keeps recent rows and open actions", { timeout: 180000 }, async () => {
  const row = (notificationId, age, over = {}) => ({
    notificationId,
    vendorId: "VENRETTTL",
    category: "booking",
    type: "booking.newRequest",
    title: notificationId,
    needsAction: false,
    readAt: null,
    createdAt: daysAgo(age),
    ...over,
  });
  await VendorNotification.collection.insertMany([
    row("expired-read", 31, { readAt: daysAgo(30) }),
    row("expired-unread", 31),
    row("recent", 29),
    row("expired-open-action", 31, { needsAction: true }),
  ]);
  const remaining = async () =>
    (await VendorNotification.find({ vendorId: "VENRETTTL" }).lean()).map((n) => n.notificationId).sort();
  const waitFor = async (expected) => {
    while (JSON.stringify(await remaining()) !== JSON.stringify(expected)) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  await waitFor(["expired-open-action", "recent"]);

  await VendorNotification.updateOne({ notificationId: "expired-open-action" }, { $set: { needsAction: false } });
  await waitFor(["recent"]);
});
