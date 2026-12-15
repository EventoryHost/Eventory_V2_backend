import mongoose from "mongoose";
import Booking, { EXTRA_CHARGE_OPEN_STATUSES } from "../models/Booking.js";
import { withPricingBreakdown } from "../utils/pricingBreakdown.js";
import { findBooking } from "./bookingController.js";
import { bookingLookupQuery } from "./customerBookingController.js";
import { bookingLookup, buildBookingDetail } from "./adminBookingController.js";
import { contextFromDeal, notifyVendor } from "../services/vendorNotificationService.js";
import {
  approveCharge,
  customerChargeView,
  raiseCharge,
  removeCharge,
  saveCharge,
  snapshot,
  withdrawCharge,
} from "../services/extraChargeService.js";

/**
 * Event-day extra charges over HTTP — vendor (raise / withdraw), customer
 * (approve; "ask about it" goes through the booking-help ticket, see
 * customerChatController.createBookingHelpRequest) and Eventory admin
 * (queue, raise for the vendor, approve with a note, remove). The rules
 * live in services/extraChargeService.js.
 */

const findChargeOn = (booking, chargeId) =>
  mongoose.isValidObjectId(chargeId) ? booking.extraCharges.id(chargeId) : null;

// The Express handlers below answer in their side's usual envelope: vendor
// and customer routes { status: "SUCCESS" | "FAILED", ... } like the rest of
// /api/bookings and /api/customer, admin routes { success, data } like the
// rest of /api/admin/bookings.
const vendorFail = (res, error) => {
  const { status, ...rest } = error;
  return res.status(status).json({ status: "FAILED", ...rest });
};
const adminFail = (res, error) => {
  const { status, ...rest } = error;
  return res.status(status).json({ success: false, ...rest });
};

const serverError = (res, label, error, admin = false) => {
  console.error(`[extraCharges] ${label}:`, error);
  return admin
    ? res.status(500).json({ success: false, message: error.message })
    : res.status(500).json({ status: "ERROR", message: label, error: error.message });
};

const vendorActor = (req, booking) => ({
  kind: "Vendor",
  id: req.authVendorId || (booking.vendorId ? String(booking.vendorId) : null),
  name: null,
});
// The signed-in admin when the portal sends its token (middlewares/adminAuth.js),
// else the name the caller gives.
const adminActor = (req) => ({ kind: "Admin", id: req.admin?.id ?? null, name: req.admin?.name || req.body?.adminName || "Eventory" });

// ─── Vendor ─────────────────────────────────────────────────

/**
 * @desc    Raise an extra charge for something the customer asked for at the venue
 * @route   POST /api/bookings/:bookingId/extra-charges
 * @body    { title, reason?, amount (pre-GST), proofPhotos?: [url] }
 */
export const raiseVendorCharge = async (req, res) => {
  try {
    const { bookingId } = req.params;
    if (!bookingId.startsWith("EVT") && !mongoose.isValidObjectId(bookingId)) {
      return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    }
    const booking = await findBooking(bookingId);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });

    const result = raiseCharge(booking, req.body, vendorActor(req, booking));
    if (result.error) return vendorFail(res, result.error);
    await booking.save();
    return res.status(201).json({
      status: "SUCCESS",
      message: "Extra charge sent to the customer for approval",
      charge: result.charge.toObject(),
      booking: withPricingBreakdown(booking),
    });
  } catch (error) {
    return serverError(res, "Failed to raise the extra charge", error);
  }
};

/**
 * @desc    Take back a charge the customer hasn't approved yet
 * @route   DELETE /api/bookings/:bookingId/extra-charges/:chargeId
 */
export const withdrawVendorCharge = async (req, res) => {
  try {
    const { bookingId, chargeId } = req.params;
    if (!bookingId.startsWith("EVT") && !mongoose.isValidObjectId(bookingId)) {
      return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    }
    const booking = await findBooking(bookingId);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    const charge = findChargeOn(booking, chargeId);
    if (!charge) return res.status(404).json({ status: "FAILED", message: "Extra charge not found" });

    const loaded = snapshot(booking, charge);
    const result = withdrawCharge(booking, chargeId, vendorActor(req, booking), { note: req.body?.note });
    if (result.error) return vendorFail(res, result.error);
    const saved = await saveCharge(booking, charge, loaded);
    if (saved.error) return vendorFail(res, saved.error);
    return res.status(200).json({
      status: "SUCCESS",
      message: "Extra charge withdrawn",
      charge: charge.toObject(),
      booking: withPricingBreakdown(booking),
    });
  } catch (error) {
    return serverError(res, "Failed to withdraw the extra charge", error);
  }
};

// ─── Customer ───────────────────────────────────────────────

/**
 * @desc    "This looks right": the customer approves a charge at the total they were shown
 * @route   POST /api/customer/bookings/:bookingId/extra-charges/:chargeId/approve
 * @body    { expectedTotal }
 */
export const approveChargeAsCustomer = async (req, res) => {
  try {
    const query = bookingLookupQuery(req.params.bookingId, req.customer._id);
    if (!query) return res.status(400).json({ status: "FAILED", message: "Invalid bookingId" });
    const booking = await Booking.findOne(query);
    if (!booking) return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    const charge = findChargeOn(booking, req.params.chargeId);
    if (!charge) return res.status(404).json({ status: "FAILED", message: "Extra charge not found" });

    const loaded = snapshot(booking, charge, { money: true });
    const by = { kind: "Customer", id: String(req.customer._id), name: req.customer.name || null };
    const result = approveCharge(booking, charge._id, by, { expectedTotal: req.body.expectedTotal });
    if (result.error) {
      // A re-priced charge keeps its new figure, so the page shows it next time.
      if (result.repriced) await saveCharge(booking, charge, loaded);
      return vendorFail(res, {
        ...result.error,
        ...(result.charge ? { charge: customerChargeView(booking, result.charge) } : {}),
      });
    }
    const saved = await saveCharge(booking, charge, loaded);
    if (saved.error) return vendorFail(res, saved.error);

    notifyVendor("payments.extraChargeApproved", {
      ...contextFromDeal(booking),
      chargeTitle: charge.title,
      amount: charge.total,
      dedupeKey: `extraCharge.approved:${charge._id}`,
    });
    return res.status(200).json({
      status: "SUCCESS",
      message: "Charge approved — it's added to your payment",
      charge: customerChargeView(booking, charge),
    });
  } catch (error) {
    return serverError(res, "Failed to approve the charge", error);
  }
};

// ─── Admin ──────────────────────────────────────────────────

const loadAdminBooking = async (req, res) => {
  const filter = bookingLookup(String(req.params.bookingId || ""));
  const booking = filter && (await Booking.findOne(filter));
  if (!booking) {
    res.status(404).json({ success: false, message: "Booking not found" });
    return null;
  }
  return booking;
};

const adminRespond = async (res, booking, charge, code = 200) =>
  res.status(code).json({ success: true, data: await buildBookingDetail(booking), charge: charge.toObject() });

/**
 * @desc    Charges waiting on someone: Pending (the customer) and OnHold
 *          (Eventory), oldest first. ?status= narrows to one status
 *          (any status, e.g. Approved, for an audit).
 * @route   GET /api/admin/bookings/extra-charges
 */
export const listChargeQueue = async (req, res) => {
  try {
    const statuses = req.query.status ? [req.query.status] : EXTRA_CHARGE_OPEN_STATUSES;
    const bookings = await Booking.find({ "extraCharges.status": { $in: statuses } })
      .select("bookingId customerId customer.name customer.phone vendorId packageSnapshot.name eventType eventDate startTime endTime status assignedEmName extraCharges paymentMilestones")
      .lean();
    const rows = bookings
      .flatMap((b) =>
        (b.extraCharges || [])
          .filter((c) => statuses.includes(c.status))
          .map((c) => ({
            bookingId: b.bookingId,
            bookingStatus: b.status,
            vendorId: b.vendorId ? String(b.vendorId) : null,
            customerName: b.customer?.name ?? null,
            customerPhone: b.customer?.phone ?? null,
            packageName: b.packageSnapshot?.name ?? null,
            eventType: b.eventType ?? null,
            eventDate: b.eventDate,
            assignedEmName: b.assignedEmName ?? null,
            charge: { ...c, paid: customerChargeView(b, c).paid },
          }))
      )
      .sort((a, z) => new Date(a.charge.raisedAt) - new Date(z.charge.raisedAt))
      .slice(0, req.query.limit);
    return res.status(200).json({
      success: true,
      data: rows,
      counts: {
        Pending: rows.filter((r) => r.charge.status === "Pending").length,
        OnHold: rows.filter((r) => r.charge.status === "OnHold").length,
      },
    });
  } catch (error) {
    return serverError(res, "list extra charges", error, true);
  }
};

/**
 * @desc    Raise a charge on the vendor's behalf (no event-day window)
 * @route   POST /api/admin/bookings/:bookingId/extra-charges
 */
export const raiseChargeAsAdmin = async (req, res) => {
  try {
    const booking = await loadAdminBooking(req, res);
    if (!booking) return;
    const result = raiseCharge(booking, req.body, adminActor(req), { enforceWindow: false });
    if (result.error) return adminFail(res, result.error);
    if (req.body.note) result.charge.history[0].note = req.body.note;
    await booking.save();
    notifyVendor("booking.updatedByEventory", {
      ...contextFromDeal(booking),
      changeSummary: `Eventory raised an extra charge for you: "${result.charge.title}". It's waiting for the customer's approval.`,
    });
    return adminRespond(res, booking, result.charge, 201);
  } catch (error) {
    return serverError(res, "raise extra charge", error, true);
  }
};

/**
 * @desc    Approve on the customer's behalf — in person at the venue, or a
 *          held charge Eventory has checked. Note required.
 * @route   POST /api/admin/bookings/:bookingId/extra-charges/:chargeId/approve
 */
export const approveChargeAsAdmin = async (req, res) => {
  try {
    const booking = await loadAdminBooking(req, res);
    if (!booking) return;
    const charge = findChargeOn(booking, req.params.chargeId);
    if (!charge) return adminFail(res, { status: 404, message: "Extra charge not found" });

    const loaded = snapshot(booking, charge, { money: true });
    const result = approveCharge(booking, charge._id, adminActor(req), {
      note: req.body.note,
      from: EXTRA_CHARGE_OPEN_STATUSES,
    });
    if (result.error) return adminFail(res, result.error);
    const saved = await saveCharge(booking, charge, loaded);
    if (saved.error) return adminFail(res, saved.error);

    notifyVendor("payments.extraChargeApproved", {
      ...contextFromDeal(booking),
      chargeTitle: charge.title,
      amount: charge.total,
      inPerson: true,
      dedupeKey: `extraCharge.approved:${charge._id}`,
    });
    return adminRespond(res, booking, charge);
  } catch (error) {
    return serverError(res, "approve extra charge", error, true);
  }
};

/**
 * @desc    Take a charge off (Pending / OnHold / Approved-but-unpaid). Note required.
 * @route   POST /api/admin/bookings/:bookingId/extra-charges/:chargeId/remove
 */
export const removeChargeAsAdmin = async (req, res) => {
  try {
    const booking = await loadAdminBooking(req, res);
    if (!booking) return;
    const charge = findChargeOn(booking, req.params.chargeId);
    if (!charge) return adminFail(res, { status: 404, message: "Extra charge not found" });

    const loaded = snapshot(booking, charge, { money: charge.status === "Approved" });
    const result = removeCharge(booking, charge._id, adminActor(req), { note: req.body.note });
    if (result.error) return adminFail(res, result.error);
    const saved = await saveCharge(booking, charge, loaded);
    if (saved.error) return adminFail(res, saved.error);

    notifyVendor("payments.extraChargeRemoved", {
      ...contextFromDeal(booking),
      chargeTitle: charge.title,
      amount: charge.total,
      note: req.body.note,
      dedupeKey: `extraCharge.removed:${charge._id}`,
    });
    return adminRespond(res, booking, charge);
  } catch (error) {
    return serverError(res, "remove extra charge", error, true);
  }
};
