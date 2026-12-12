import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCustomerWhatsAppJobs,
  finalBillOf,
  milestonesDueSoon,
  milestonesOverdue,
} from "../../src/services/customerWhatsAppScheduler.js";
import { autoCompleteCheck, chaseFrom, finalBillOpensAt, isFinalBillMilestone } from "../../src/utils/finalBill.js";
import { buildFinalInvoice } from "../../src/services/invoiceService.js";
import { configFrom } from "./helpers.mjs";

// Event 14 Dec 2026, 18:00–22:00 IST. Stored as IST midnight.
const EVENT_DATE = new Date("2026-12-13T18:30:00Z");
const ist = (iso) => new Date(`${iso}+05:30`);

const booking = (overrides = {}) => ({
  _id: "b1",
  bookingId: "EVT1",
  customerId: "c1",
  eventGroupId: "g1",
  status: "Confirmed",
  confirmedAt: new Date("2026-11-01T00:00:00Z"),
  eventDate: EVENT_DATE,
  startTime: "18:00",
  endTime: "22:00",
  setupCompletedAt: null,
  teardownCompletedAt: null,
  paymentMilestones: [],
  totalAmount: 30000,
  totalReceived: 10000,
  refund: null,
  ...overrides,
});
const finalMs = (id, amount, extra = {}) => ({ _id: id, title: "Final payment", status: "Pending", amount, dueDate: EVENT_DATE, ...extra });

// ── When the bill opens ──────────────────────────────────────────────────
test("bill opens at the event's end once every vendor finished setup; else 2 h later", () => {
  const a = booking({ setupCompletedAt: ist("2026-12-14T17:00:00") });
  const b = booking({ bookingId: "EVT2", endTime: "23:00", setupCompletedAt: null });
  let r = finalBillOpensAt([a, b]);
  assert.equal(r.end.getTime(), ist("2026-12-14T23:00:00").getTime(), "the whole span's end");
  assert.equal(r.allDone, false);
  assert.equal(r.opensAt.getTime(), ist("2026-12-15T01:00:00").getTime(), "fallback: 2 h after the end");
  r = finalBillOpensAt([a, { ...b, setupCompletedAt: ist("2026-12-14T19:00:00") }]);
  assert.equal(r.opensAt.getTime(), ist("2026-12-14T23:00:00").getTime());
  // Teardown (even next day) isn't needed; a cancelled booking doesn't hold it up.
  r = finalBillOpensAt([a, { ...b, status: "Cancelled" }]);
  assert.equal(r.opensAt.getTime(), ist("2026-12-14T22:00:00").getTime());
});

test("final-bill instalments: due on/after the event day, and every extra charge", () => {
  const b = booking();
  assert.equal(isFinalBillMilestone(b, finalMs("f", 100)), true);
  assert.equal(isFinalBillMilestone(b, { dueDate: ist("2026-12-01T00:00:00") }), false);
  assert.equal(isFinalBillMilestone(b, { dueDate: ist("2026-12-01T00:00:00"), extraChargeId: "x" }), true);
  assert.equal(isFinalBillMilestone(b, { dueDate: null }), false);
});

test("a final-bill instalment can't be chased before the IST day after the event", () => {
  const b = booking();
  assert.equal(chaseFrom(b, finalMs("f", 1)).getTime(), ist("2026-12-15T00:00:00").getTime());
  const overnight = booking({ startTime: "20:00", endTime: "02:00" });
  assert.equal(chaseFrom(overnight, finalMs("f", 1)).getTime(), ist("2026-12-16T00:00:00").getTime(), "ends after midnight");
  const early = { dueDate: ist("2026-12-01T00:00:00") };
  assert.equal(chaseFrom(b, early).getTime(), early.dueDate.getTime(), "ordinary instalments keep their date");
});

// ── Per-booking reminders leave the final bill alone ────────────────────
test("per-booking reminders skip event-day instalments and extra charges (no 'overdue' minutes after approving)", () => {
  const b = booking({
    paymentMilestones: [
      { _id: "p2", status: "Pending", amount: 5000, dueDate: ist("2026-12-13T10:00:00") },
      finalMs("final", 15000),
      { _id: "extra", status: "PaymentDue", amount: 2832, dueDate: ist("2026-12-14T20:00:00"), extraChargeId: "c1" },
    ],
  });
  assert.deepEqual(milestonesDueSoon(b, ist("2026-12-12T10:00:00"), 48).map((m) => m._id), ["p2"]);
  assert.deepEqual(milestonesOverdue(b, ist("2026-12-14T20:05:00")).map((m) => m._id), ["p2"]);
});

// ── The one final-bill message ──────────────────────────────────────────
function jobs(group) {
  const sent = [];
  const events = {
    finalBillReady: async (bill) => (sent.push(["ready", bill.key, bill.amount, bill.bookings.map((b) => b.bookingId).join(",")]), { status: "submitted" }),
    finalBillOverdue: async (bill) => (sent.push(["overdue", bill.key, bill.amount]), { status: "submitted" }),
  };
  const finders = { finalBillCandidates: async () => group, eventGroup: async () => group };
  return { sent, jobs: createCustomerWhatsAppJobs({ events, finders, retryDue: async () => 0, getConfig: configFrom({}) }) };
}

const twoVendors = () => [
  booking({ setupCompletedAt: ist("2026-12-14T17:00:00"), paymentMilestones: [finalMs("f1", 15000.5), { _id: "x", status: "Received", amount: 10000, dueDate: ist("2026-11-01T00:00:00") }] }),
  booking({
    _id: "b2",
    bookingId: "EVT2",
    setupCompletedAt: ist("2026-12-14T17:30:00"),
    paymentMilestones: [finalMs("f2", 20000), { _id: "e", status: "PaymentDue", amount: 2832, dueDate: ist("2026-12-14T20:00:00"), extraChargeId: "c1" }],
  }),
];

test("one message per event when the bill opens, with the whole amount; nothing before", async () => {
  const group = twoVendors();
  const { sent, jobs: j } = jobs(group);
  // 21:59: the event hasn't ended. (Send window 9–21 IST by default, so test at 21:30/next morning.)
  assert.equal(await j.whatsappFinalBill(ist("2026-12-14T20:30:00")), 0);
  const bill = finalBillOf(group, ist("2026-12-15T09:30:00"));
  assert.equal(bill.amount, 37832.5, "₹15,000.50 + ₹20,000 + ₹2,832 to the paisa");
  await j.whatsappFinalBill(ist("2026-12-15T09:30:00"));
  assert.deepEqual(sent, [["ready", "g:g1", 37832.5, "EVT1,EVT2"]]);
  assert.equal(await j.whatsappFinalBillOverdue(ist("2026-12-15T09:30:00")), 0, "never the same morning as 'ready'");
});

test("a vendor who never tapped setup holds the bill up only 2 hours", () => {
  const group = twoVendors();
  group[1].setupCompletedAt = null;
  assert.equal(finalBillOf(group, ist("2026-12-14T23:30:00")), null);
  assert.ok(finalBillOf(group, ist("2026-12-15T00:00:00")));
});

test("nothing to pay: the bill settles itself, no message", async () => {
  const group = twoVendors().map((b) => ({ ...b, paymentMilestones: b.paymentMilestones.map((m) => ({ ...m, status: "Received" })) }));
  assert.equal(finalBillOf(group, ist("2026-12-15T09:30:00")), null);
  const { sent, jobs: j } = jobs(group);
  await j.whatsappFinalBill(ist("2026-12-15T09:30:00"));
  assert.equal(sent.length, 0);
});

test("still unpaid: chased once from 12 h after the bill opened, within 3 days", async () => {
  const group = twoVendors();
  const { sent, jobs: j } = jobs(group);
  await j.whatsappFinalBillOverdue(ist("2026-12-15T10:30:00"));
  assert.deepEqual(sent, [["overdue", "g:g1", 37832.5]]);
  const later = jobs(group);
  assert.equal(await later.jobs.whatsappFinalBillOverdue(ist("2026-12-18T11:00:00")), 0, "stale after 3 days");
});

// ── Auto-complete ───────────────────────────────────────────────────────
test("auto-complete: paid + teardown + nothing open; else 48 h after the event", () => {
  const paid = { paymentMilestones: [{ status: "Received", amount: 30000 }] };
  const end = ist("2026-12-14T22:00:00");
  const after = new Date(end.getTime() + 60_000);
  assert.equal(autoCompleteCheck(booking({ ...paid, teardownCompletedAt: after }), after).blocked, null);
  assert.equal(autoCompleteCheck(booking({ ...paid }), after).blocked, "teardown not done");
  const r = autoCompleteCheck(booking({ ...paid }), new Date(end.getTime() + 48 * 3600_000));
  assert.equal(r.blocked, null);
  assert.equal(r.teardownFallback, true);
  const t = booking({ ...paid, teardownCompletedAt: after });
  assert.equal(autoCompleteCheck(t, ist("2026-12-14T21:00:00")).blocked, "event not over");
  assert.equal(autoCompleteCheck({ ...t, paymentMilestones: [{ status: "PaymentDue", amount: 1 }] }, after).blocked, "not fully paid");
  assert.equal(autoCompleteCheck({ ...t, extraCharges: [{ status: "OnHold" }] }, after).blocked, "charge open");
  assert.equal(autoCompleteCheck({ ...t, dayRequests: [{ status: "Pending" }] }, after).blocked, "day request pending");
  assert.equal(autoCompleteCheck({ ...t, issues: [{ status: "Open" }] }, after).blocked, "issue open");
  assert.equal(autoCompleteCheck({ ...t, changeRequests: [{ status: "Pending" }] }, after).blocked, "request pending");
  assert.equal(autoCompleteCheck({ ...t, status: "Cancelled" }, after).blocked, "not confirmed");
  assert.equal(autoCompleteCheck({ ...t, extraCharges: [{ status: "Removed" }, { status: "Approved" }] }, after).blocked, null);
});

// ── Final invoice ───────────────────────────────────────────────────────
const sum = (rows) => Math.round(rows.reduce((s, r) => s + Math.round(r.amount * 100), 0)) / 100;

test("final invoice: package, each extra charge, GST, service fee and round-off add up to exactly what was paid", () => {
  // ₹50,000 package + ₹2,400 extra (pre-GST) at 18% = ₹61,832; fee ₹2,762.55
  // → ₹64,594.55 priced; checkout rounded up, so ₹64,650 was paid in all.
  const inv = buildFinalInvoice({
    packageSnapshot: { name: "Marigold Stage" },
    pricing: { basePrice: 50000, additionalCharges: 2400, taxRatePct: 18 },
    extraCharges: [
      { title: "Photo wall", amount: 2400, tax: 432, total: 2832, status: "Approved" },
      { title: "Fog", amount: 1000, tax: 180, total: 1180, status: "Removed" },
    ],
    convenienceFee: 2762.55,
    totalAmount: 61832,
    totalReceived: 64650,
    paymentMilestones: [
      { title: "Booking token", amount: 16000, status: "Received", receivedDate: new Date("2026-11-01") },
      { title: "Final payment", amount: 45818, status: "Received", receivedDate: new Date("2026-12-15") },
      { title: "Extra: Photo wall", amount: 2832, status: "Received", receivedDate: new Date("2026-12-15"), extraChargeId: "c" },
    ],
  });
  const labels = inv.lineItems.map((l) => l.label);
  assert.deepEqual(labels, ["Marigold Stage", "Extra: Photo wall", "Taxes (18% GST)", "Service & security fee", "Round-off"]);
  assert.equal(inv.lineItems.find((l) => l.type === "Tax").amount, 9432);
  assert.equal(inv.roundOff, 55.45);
  assert.equal(inv.totalAmount, 64650);
  assert.equal(sum(inv.lineItems), 64650, "lines reconcile to the total");
  assert.equal(sum(inv.payments), 64650, "payments reconcile to the total");
  assert.equal(inv.extrasTotal, 2832, "removed charges are not billed");
  assert.equal(inv.amountDue, 0);
});

test("final invoice: a token no instalment records shows as 'Paid at booking'; an Eventory override stays its own line", () => {
  const inv = buildFinalInvoice({
    pricing: { basePrice: 10000, additionalCharges: 1500, additionalChargesLabel: "Generator", taxRatePct: 0 },
    extraCharges: [{ title: "Lights", amount: 1000, tax: 0, total: 1000, status: "Approved" }],
    totalAmount: 11500,
    totalReceived: 11500,
    paymentMilestones: [{ title: "Final payment", amount: 9500, status: "Received", receivedDate: new Date("2026-12-15") }],
  });
  assert.deepEqual(inv.lineItems.map((l) => [l.label, l.amount]), [["Package", 10000], ["Extra: Lights", 1000], ["Generator", 500]]);
  assert.deepEqual(inv.payments.map((p) => [p.label, p.amount]), [["Paid at booking", 2000], ["Final payment", 9500]]);
  assert.equal(sum(inv.lineItems), inv.totalAmount);
});
