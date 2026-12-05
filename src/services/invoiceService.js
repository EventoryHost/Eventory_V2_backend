import PDFDocument from "pdfkit";
import Invoice from "../models/Invoice.js";
import { generateISTId } from "../utils/idGenerator.js";
import { buildPricingBreakdown, withPricingBreakdown } from "../utils/pricingBreakdown.js";
import FinalInvoice from "../models/FinalInvoice.js";
import { round2 } from "../utils/money.js";

/**
 * Phase 5 Step 24 — Invoice model + PDF generation/download. Two
 * responsibilities, kept in one file since both are small and only ever
 * used together from customerInvoiceController.js (same "one small
 * service file per feature area" pattern as milestonePaymentService.js):
 * getOrCreateInvoiceForBooking (the model side) and renderInvoicePdf (the
 * PDF side).
 */

/**
 * @desc Idempotent — returns the existing Invoice for this Booking if one
 * was already issued (one Invoice per Booking, see Invoice.js's own
 * comment on why), otherwise creates one as a FROZEN SNAPSHOT of the
 * Booking's current charges/amounts. Deliberately does NOT update an
 * existing invoice if the Booking has since received more payments (e.g.
 * a Step 22 milestone payment after this invoice was first issued) — an
 * invoice, once issued, is a fixed record of what it said at the time;
 * re-issuing to reflect new payments would need an explicit "re-issue"
 * action, not built here (not asked for by this step).
 */
export async function getOrCreateInvoiceForBooking(booking, vendor) {
  const existing = await Invoice.findOne({ bookingId: booking._id });
  if (existing) return existing;

  // REWRITTEN 2026-08-27 — Booking.js's charges[] is gone vendor-side (prod
  // merge), replaced by `pricing`. See customerBookingController.js's
  // getBookingDetail for the identical reshape/reasoning — kept consistent
  // between the two rather than diverging.
  const { pricingBreakdown } = withPricingBreakdown(booking);
  const discountRow = pricingBreakdown.deductions.find((d) => d.key === "discountAllowed");
  const charges = [
    { label: booking.packageSnapshot?.name || "Package", amount: pricingBreakdown.originalPackagePrice, type: "Base" },
    ...pricingBreakdown.additions.map((a) => ({ label: a.label, amount: a.amount, type: "Fee" })),
    ...pricingBreakdown.deductions.filter((d) => d.key !== "discountAllowed").map((d) => ({ label: d.label, amount: d.amount, type: "Fee" })),
    // Tax line only when GST actually applies (vendor set a rate) — no
    // zero-rate row on a GST-free package. Matches the totals-row guard
    // (`if (invoice.taxAmount)`) further down and getBookingDetail.
    ...(pricingBreakdown.tax.amount ? [{ label: pricingBreakdown.tax.label, amount: pricingBreakdown.tax.amount, type: "Tax" }] : []),
  ];
  const subtotal = pricingBreakdown.subtotal;
  const taxAmount = pricingBreakdown.tax.amount;
  const discountAmount = discountRow ? Math.abs(discountRow.amount) : 0;

  return Invoice.create({
    invoiceNumber: generateISTId("INV"),
    bookingId: booking._id,
    customerId: booking.customerId,
    vendorId: booking.vendorId,
    customerSnapshot: {
      name: booking.customer?.name || null,
      phone: booking.customer?.phone || null,
      email: booking.customer?.email || null,
    },
    vendorSnapshot: {
      // pocName, not businessName — the customer's invoice must show the
      // vendor's real name, never their business name (2026-09-14).
      pocName: vendor?.pocName || null,
      city: vendor?.city || null,
    },
    packageSnapshot: {
      name: booking.packageSnapshot?.name || null,
      vendorType: booking.packageSnapshot?.vendorType || null,
    },
    lineItems: charges.map((c) => ({ label: c.label, amount: c.amount, type: c.type })),
    subtotal,
    taxAmount,
    discountAmount,
    totalAmount: booking.totalAmount || 0,
    totalReceivedAtIssue: booking.totalReceived || 0,
    amountDueAtIssue: Math.max(0, (booking.totalAmount || 0) - (booking.totalReceived || 0)),
    eventDate: booking.eventDate || null,
  });
}

/**
 * @desc Renders an Invoice document to a PDF buffer with pdfkit (pure
 * Node.js, no browser dependency — added for this step, see info.txt).
 * Plain, structured layout: header, parties, line items table, totals —
 * deliberately unstyled/simple rather than a fabricated "branded" design
 * nobody specified.
 */
export function renderInvoicePdf(invoice, booking) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(20).text("Invoice", { align: "left" });
    doc.moveDown(0.5);
    doc.fontSize(10).fillColor("#555").text(`Invoice #: ${invoice.invoiceNumber}`);
    doc.text(`Issued: ${invoice.issuedAt.toDateString()}`);
    doc.text(`Booking ID: ${booking.bookingId}`);
    if (invoice.eventDate) doc.text(`Event Date: ${new Date(invoice.eventDate).toDateString()}`);
    doc.fillColor("#000");
    doc.moveDown();

    doc.fontSize(12).text("Billed to:", { underline: true });
    doc.fontSize(10).text(invoice.customerSnapshot.name || "Customer");
    if (invoice.customerSnapshot.phone) doc.text(invoice.customerSnapshot.phone);
    if (invoice.customerSnapshot.email) doc.text(invoice.customerSnapshot.email);
    doc.moveDown(0.5);

    doc.fontSize(12).text("Vendor:", { underline: true });
    doc.fontSize(10).text(invoice.vendorSnapshot.pocName || "Vendor");
    if (invoice.vendorSnapshot.city) doc.text(invoice.vendorSnapshot.city);
    if (invoice.packageSnapshot.name) doc.text(`Package: ${invoice.packageSnapshot.name}`);
    doc.moveDown();

    // Line items table — simple two-column layout, no external table lib.
    doc.fontSize(12).text("Charges", { underline: true });
    doc.moveDown(0.3);
    const colLabelX = 50;
    const colAmountX = 450;
    doc.fontSize(10);
    (invoice.lineItems || []).forEach((item) => {
      const y = doc.y;
      doc.text(item.label, colLabelX, y, { width: colAmountX - colLabelX - 10 });
      doc.text(`Rs. ${item.amount.toFixed(2)}`, colAmountX, y, { width: 100, align: "right" });
      doc.moveDown(0.2);
    });

    doc.moveDown(0.5);
    doc.moveTo(colLabelX, doc.y).lineTo(545, doc.y).strokeColor("#ccc").stroke();
    doc.moveDown(0.3);

    const totalsRow = (label, value, opts = {}) => {
      const y = doc.y;
      doc.fontSize(opts.bold ? 11 : 10).text(label, colLabelX, y, { width: colAmountX - colLabelX - 10 });
      doc.fontSize(opts.bold ? 11 : 10).text(`Rs. ${value.toFixed(2)}`, colAmountX, y, { width: 100, align: "right" });
      doc.moveDown(0.2);
    };
    totalsRow("Subtotal", invoice.subtotal);
    if (invoice.taxAmount) totalsRow("Tax", invoice.taxAmount);
    if (invoice.discountAmount) totalsRow("Discount", -invoice.discountAmount);
    totalsRow("Total Amount", invoice.totalAmount, { bold: true });
    totalsRow("Received (as of this invoice)", invoice.totalReceivedAtIssue);
    totalsRow("Amount Due (as of this invoice)", invoice.amountDueAtIssue, { bold: true });

    doc.moveDown();
    doc.fontSize(8).fillColor("#888").text(
      "This invoice reflects amounts as of the date it was first issued. It is not automatically updated by later payments — see the booking's own payment timeline for the current status.",
      colLabelX,
      doc.y,
      { width: 495 }
    );

    doc.end();
  });
}

// ─── Final invoice (final bill, 2026-12-05) ──────────────────────────────────

const paise = (n) => Math.round((Number(n) || 0) * 100);
const rupees = (p) => p / 100;

/**
 * The final invoice's figures for a fully paid `booking` (pure; no I/O).
 * Lines: the package as priced, each approved extra charge (before GST; its
 * GST is in the tax line), the rest of the breakdown, tax, the service fee
 * and a round-off that makes the total exactly what was received.
 */
export function buildFinalInvoice(booking) {
  const plain = typeof booking.toObject === "function" ? booking.toObject() : booking;
  const bd = buildPricingBreakdown(plain);
  const approved = (plain.extraCharges || []).filter((c) => c.status === "Approved");
  const extrasPre = approved.reduce((sum, c) => sum + paise(c.amount), 0);

  const lines = [{ label: plain.packageSnapshot?.name || "Package", amount: bd.originalPackagePrice, type: "Base" }];
  for (const row of bd.additions) {
    if (row.key !== "additionalCharges") {
      lines.push({ label: row.label, amount: row.amount, type: "Addon" });
      continue;
    }
    // Itemise the approved extra charges; anything else in the row is
    // Eventory's own "Additional Charges" override.
    for (const c of approved) lines.push({ label: `Extra: ${c.title}`, amount: c.amount, type: "Extra" });
    const rest = paise(row.amount) - extrasPre;
    if (Math.abs(rest) >= 1) lines.push({ label: row.label, amount: rupees(rest), type: "Addon" });
  }
  for (const row of bd.deductions) {
    lines.push({ label: row.label, amount: row.amount, type: row.key === "discountAllowed" ? "Discount" : "Addon" });
  }
  if (bd.tax.amount) lines.push({ label: bd.tax.label, amount: bd.tax.amount, type: "Tax" });

  const fee = paise(plain.convenienceFee);
  if (fee) lines.push({ label: "Service & security fee", amount: rupees(fee), type: "ServiceFee" });

  // Payments: each received instalment, and a token no instalment records.
  const receivedMs = (plain.paymentMilestones || []).filter((m) => m.status === "Received" && m.amount > 0);
  const msTotal = receivedMs.reduce((sum, m) => sum + paise(m.amount), 0);
  const received = Math.max(paise(plain.totalReceived), msTotal);
  const payments = [];
  if (received - msTotal >= 1) payments.push({ label: "Paid at booking", amount: rupees(received - msTotal), paidOn: plain.confirmedAt || plain.createdAt || null });
  for (const m of [...receivedMs].sort((a, b) => new Date(a.receivedDate || 0) - new Date(b.receivedDate || 0))) {
    payments.push({ label: m.title, amount: m.amount, paidOn: m.receivedDate || null });
  }

  // The total is what was paid; the gap to the priced lines is round-off
  // (checkout's ₹100 round-up, milestone rounding).
  const priced = paise(bd.finalAmount) + fee;
  const roundOff = received - priced;
  if (Math.abs(roundOff) >= 1) {
    lines.push({ label: Math.abs(roundOff) <= 10000 ? "Round-off" : "Adjustments", amount: rupees(roundOff), type: "RoundOff" });
  }
  const discountRow = bd.deductions.find((d) => d.key === "discountAllowed");
  const extrasTax = approved.reduce((sum, c) => sum + paise(c.total), 0);

  return {
    lineItems: lines.map((l) => ({ ...l, amount: round2(l.amount) })),
    packageTotal: bd.finalAmount,
    taxAmount: bd.tax.amount,
    discountAmount: discountRow ? Math.abs(discountRow.amount) : 0,
    extrasTotal: rupees(extrasTax),
    serviceFee: rupees(fee),
    roundOff: rupees(Math.abs(roundOff) >= 1 ? roundOff : 0),
    totalAmount: rupees(received),
    payments,
    totalReceived: rupees(received),
    amountDue: 0,
  };
}

/**
 * The booking's final invoice — issued once it's fully paid, reused while
 * nothing has changed, and re-issued as a new revision when a later
 * payment (an extra charge after the final payment) changed the totals.
 */
export async function getOrCreateFinalInvoice(booking, vendor) {
  const figures = buildFinalInvoice(booking);
  const latest = await FinalInvoice.findOne({ bookingId: String(booking._id) }).sort({ revision: -1 });
  if (latest && paise(latest.totalReceived) === paise(figures.totalReceived) && latest.lineItems.length === figures.lineItems.length) {
    return latest;
  }
  try {
    return await FinalInvoice.create({
      ...figures,
      bookingId: String(booking._id),
      bookingRef: booking.bookingId,
      revision: (latest?.revision || 0) + 1,
      customerId: booking.customerId,
      vendorId: String(booking.vendorId),
      customerSnapshot: { name: booking.customer?.name || null, phone: booking.customer?.phone || null, email: booking.customer?.email || null },
      vendorSnapshot: { pocName: vendor?.pocName || null, city: vendor?.city || null },
      packageSnapshot: { name: booking.packageSnapshot?.name || null, vendorType: booking.packageSnapshot?.vendorType || null },
      eventDate: booking.eventDate || null,
    });
  } catch (error) {
    // Two downloads at once: the other one issued it.
    const again = await FinalInvoice.findOne({ bookingId: String(booking._id) }).sort({ revision: -1 });
    if (again) return again;
    throw error;
  }
}

/** The final invoice as a PDF, same plain layout as the provisional one. */
export function renderFinalInvoicePdf(invoice) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const money = (v) => `Rs. ${Number(v).toFixed(2)}`;
    const L = 50;
    const R = 450;
    const row = (label, value, opts = {}) => {
      const y = doc.y;
      doc.fontSize(opts.bold ? 11 : 10).text(label, L, y, { width: R - L - 10 });
      doc.fontSize(opts.bold ? 11 : 10).text(value, R, y, { width: 100, align: "right" });
      doc.moveDown(0.2);
    };
    const rule = () => {
      doc.moveDown(0.3);
      doc.moveTo(L, doc.y).lineTo(545, doc.y).strokeColor("#ccc").stroke();
      doc.moveDown(0.3);
    };
    const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "");

    doc.fontSize(20).text("Final invoice", { align: "left" });
    doc.moveDown(0.5);
    doc.fontSize(10).fillColor("#555").text(`Invoice #: ${invoice.invoiceNumber}${invoice.revision > 1 ? ` (revision ${invoice.revision})` : ""}`);
    doc.text(`Issued: ${day(invoice.issuedAt)}`);
    doc.text(`Booking ID: ${invoice.bookingRef}`);
    if (invoice.eventDate) doc.text(`Event date: ${day(invoice.eventDate)}`);
    doc.fillColor("#000").moveDown();

    doc.fontSize(12).text("Billed to:", { underline: true });
    doc.fontSize(10).text(invoice.customerSnapshot?.name || "Customer");
    if (invoice.customerSnapshot?.phone) doc.text(invoice.customerSnapshot.phone);
    if (invoice.customerSnapshot?.email) doc.text(invoice.customerSnapshot.email);
    doc.moveDown(0.5);
    doc.fontSize(12).text("Vendor:", { underline: true });
    doc.fontSize(10).text(invoice.vendorSnapshot?.pocName || "Vendor");
    if (invoice.vendorSnapshot?.city) doc.text(invoice.vendorSnapshot.city);
    if (invoice.packageSnapshot?.name) doc.text(`Package: ${invoice.packageSnapshot.name}`);
    doc.moveDown();

    doc.fontSize(12).text("Charges", { underline: true });
    doc.moveDown(0.3);
    for (const item of invoice.lineItems || []) row(item.label, money(item.amount));
    rule();
    row("Total", money(invoice.totalAmount), { bold: true });
    doc.moveDown();

    doc.fontSize(12).text("Payments", { underline: true });
    doc.moveDown(0.3);
    for (const p of invoice.payments || []) row(`${p.label}${p.paidOn ? ` · ${day(p.paidOn)}` : ""}`, money(p.amount));
    rule();
    row("Total paid", money(invoice.totalReceived), { bold: true });
    row("Amount due", money(invoice.amountDue), { bold: true });

    doc.moveDown();
    doc.fontSize(8).fillColor("#888").text(
      "Extra charges are listed before GST; their GST is included in the tax line. The service & security fee includes its GST.",
      L,
      doc.y,
      { width: 495 }
    );
    doc.end();
  });
}

export default { getOrCreateInvoiceForBooking, renderInvoicePdf, buildFinalInvoice, getOrCreateFinalInvoice, renderFinalInvoicePdf };
