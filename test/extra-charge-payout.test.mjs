/**
 * Vendor payout records for event-day extra charges.
 *
 *   node --test --test-timeout=240000 test/extra-charge-payout.test.mjs
 *
 * Runs recordVendorMilestoneDue against a THROWAWAY database on the
 * MONGO_URI cluster and empties it afterwards. The rule under test: an extra
 * charge's payment is owed to the vendor on top of the package (never
 * capped at ₹0 by the package's invoice value), at the booking's own
 * commission / TCS terms, and it doesn't eat into the package's totals.
 */
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

const DB = `eventory_payout_test_${Date.now()}`;
assert.match(DB, /^eventory_payout_test_\d+$/);
await mongoose.connect(process.env.MONGO_URI, { dbName: DB });
assert.equal(mongoose.connection.db.databaseName, DB, "refusing to run outside the throwaway database");

const { default: Transaction } = await import("../src/models/Transaction.js");
const { recordVendorMilestoneDue } = await import("../src/services/vendorPayoutService.js");

before(() => Transaction.init());
after(async () => {
  // The cluster user can't dropDatabase: empty the throwaway one instead.
  if (mongoose.connection.db.databaseName === DB) {
    for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
      await mongoose.connection.db.dropCollection(name).catch(() => mongoose.connection.db.collection(name).deleteMany({}));
    }
  }
  await mongoose.disconnect();
});

// Package: ₹10,000 + 18% GST = ₹11,800 invoice; commission ₹500 (5%),
// GST on it ₹90, TCS 0.5% = ₹50 (GST-registered vendor).
const snapshot = {
  vendorServiceValue: 10000,
  vendorGst: 1800,
  vendor_commission_at_booking: 500,
  vendorCommissionRate: 5,
  gstOnCommission: 90,
  tcs: 50,
  pricing_rule_version: "test-v1",
};

let seq = 0;
const makeBooking = (charges = []) => ({
  _id: new mongoose.Types.ObjectId(),
  bookingId: `BKTEST${Date.now()}${seq++}`,
  vendorId: "VENTEST",
  customer: { name: "Test" },
  eventDate: new Date(),
  commercialSnapshot: snapshot,
  extraCharges: charges,
});
// ₹1,000 pre-GST + 18% = ₹1,180 for the customer.
const makeCharge = (over = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  amount: 1000,
  taxRatePct: 18,
  taxIncluded: false,
  tax: 180,
  total: 1180,
  ...over,
});

test("extra charge paid after the package is fully paid is still owed to the vendor", async () => {
  const charge = makeCharge();
  const booking = makeBooking([charge]);

  const pkg = await recordVendorMilestoneDue({ booking, milestoneTitle: "Full", grossAmount: 11800 });
  assert.equal(pkg.amount, 11800 - 500 - 90 - 50);

  const extra = await recordVendorMilestoneDue({
    booking,
    milestoneTitle: "Extra: Lights",
    grossAmount: 1180,
    extraChargeId: charge._id,
  });
  assert.equal(String(extra.extraChargeId), String(charge._id));
  assert.equal(extra.vendorGrossAmount, 1180);
  assert.equal(extra.commission, 50); // 5% of 1,000
  assert.equal(extra.gstOnCommission, 9); // 18% of 50
  assert.equal(extra.tcs, 5); // 0.5% of 1,000
  assert.equal(extra.amount, 1180 - 50 - 9 - 5);
  assert.equal(extra.commissionRatePercent, 5);
});

test("extra charge paid first doesn't shrink the package's last instalment", async () => {
  const charge = makeCharge();
  const booking = makeBooking([charge]);

  await recordVendorMilestoneDue({ booking, milestoneTitle: "Token", grossAmount: 2000 });
  await recordVendorMilestoneDue({ booking, milestoneTitle: "Extra: Lights", grossAmount: 1180, extraChargeId: charge._id });
  await recordVendorMilestoneDue({ booking, milestoneTitle: "Balance", grossAmount: 9800 });

  const rows = await Transaction.find({ bookingId: booking.bookingId }).lean();
  const pkgRows = rows.filter((r) => !r.extraChargeId);
  const sum = (list, k) => Math.round(list.reduce((s, r) => s + (r[k] || 0), 0) * 100) / 100;
  assert.equal(sum(pkgRows, "vendorGrossAmount"), 11800);
  assert.equal(sum(pkgRows, "commission"), 500);
  assert.equal(sum(pkgRows, "amount"), 11800 - 500 - 90 - 50);
  assert.equal(sum(rows, "amount"), 11800 - 640 + 1180 - 64);
});

test("a part-paid charge splits proportionally and never over-records", async () => {
  const charge = makeCharge();
  const booking = makeBooking([charge]);

  const first = await recordVendorMilestoneDue({ booking, milestoneTitle: "Extra: Lights (part paid)", grossAmount: 590, extraChargeId: charge._id });
  assert.equal(first.commission, 25);
  const second = await recordVendorMilestoneDue({ booking, milestoneTitle: "Extra: Lights", grossAmount: 590, extraChargeId: charge._id });
  assert.equal(second.commission, 25);
  const third = await recordVendorMilestoneDue({ booking, milestoneTitle: "Extra: Lights", grossAmount: 590, extraChargeId: charge._id });
  assert.equal(third.vendorGrossAmount, 0);
  assert.equal(third.amount, 0);
});

test("GST-inclusive charge takes commission on its pre-GST value", async () => {
  const charge = makeCharge({ amount: 1180, tax: 0, total: 1180, taxIncluded: true });
  const booking = makeBooking([charge]);
  const row = await recordVendorMilestoneDue({ booking, milestoneTitle: "Extra: Lights", grossAmount: 1180, extraChargeId: charge._id });
  assert.equal(row.commission, 50);
  assert.equal(row.tcs, 5);
});

test("trial bookings (₹0 commission) charge nothing on extras either", async () => {
  const charge = makeCharge();
  const booking = makeBooking([charge]);
  booking.commercialSnapshot = { ...snapshot, vendor_commission_at_booking: 0, gstOnCommission: 0 };
  const row = await recordVendorMilestoneDue({ booking, milestoneTitle: "Extra: Lights", grossAmount: 1180, extraChargeId: charge._id });
  assert.equal(row.commission, 0);
  assert.equal(row.gstOnCommission, 0);
  assert.equal(row.amount, 1180 - 5);
});
