import express from "express";
import {
  getExceptionQueue,
  getExceptionQueueCount,
  getAllPending,
  getBookingDetails,
  getStats,
  getAllBookings,
  getTodaysBookings,
  assignEmToBooking,
  updateBooking,
  updateRefundStatus,
} from "../controllers/adminBookingController.js";
import {
  createAdminBooking,
  acknowledgeBooking,
  declineBooking,
  cancelBooking,
  respondToRequests,
  changeBookingDetails,
  reassignBooking,
  completeBooking,
  eventDayStep,
  setGroundContact,
  removeGroundContact,
  addDayRequest,
  updateDayRequest,
  updateIssue,
  previewAdminCancellation,
  verifyCommitmentEvent,
  adminCreateLmc,
  adminFulfilmentMilestone,
  adminRecoveryOverlay,
  assessVendorFailure,
} from "../controllers/adminBookingOpsController.js";
import {
  listChargeQueue,
  raiseChargeAsAdmin,
  approveChargeAsAdmin,
  removeChargeAsAdmin,
} from "../controllers/extraChargeController.js";
import {
  adminRaiseExtraChargeSchema,
  adminExtraChargeDecisionSchema,
  extraChargeQueueQuerySchema,
} from "../validators/extraChargeValidators.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import {
  adminUpdateBookingSchema,
  adminCreateBookingSchema,
  adminRespondSchema,
  adminChangeDetailsSchema,
  adminDeclineSchema,
  adminCancelSchema,
  adminReassignSchema,
  adminCompleteSchema,
  adminEventDayStepSchema,
  adminGroundContactSchema,
  adminDayRequestSchema,
  adminDayRequestUpdateSchema,
  adminIssueUpdateSchema,
  adminVerifyCommitmentSchema,
  adminLmcSchema,
  adminFulfilmentMilestoneSchema,
  adminRecoveryOverlaySchema,
  adminFailureAssessSchema,
} from "../validators/adminBookingValidators.js";

const router = express.Router();
const body = (schema) => validateRequest(schema, "body");

router.get("/exception-queue", getExceptionQueue);
router.get("/exception-queue/count", getExceptionQueueCount);
router.get("/pending", getAllPending);
router.get("/stats", getStats);
router.get("/all", getAllBookings);
router.get("/today", getTodaysBookings);
/**
 * @swagger
 * /api/admin/bookings/extra-charges:
 *   get:
 *     summary: Event-day extra charges waiting on someone
 *     description: >
 *       Pending (waiting for the customer) and OnHold (the customer asked
 *       about it — Eventory approves or removes it), oldest first, one row
 *       per charge with its booking. `?status=` lists one status instead
 *       (e.g. Approved, for an audit).
 *     tags: [Admin Bookings]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [Pending, Approved, OnHold, Removed, Withdrawn] } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 200 } }
 *     responses:
 *       200: { description: "{ success, data: [{ bookingId, customerName, packageName, eventDate, assignedEmName, charge }], counts }" }
 */
router.get("/extra-charges", validateRequest(extraChargeQueueQuerySchema, "query"), listChargeQueue);

router.get("/:bookingId", getBookingDetails);

// The admin books a package for a customer.
router.post("/", body(adminCreateBookingSchema), createAdminBooking);

// Workflow actions on the vendor's or the customer's behalf
// (adminBookingOpsController.js). All accept the EVT... id or the Mongo _id.
router.put("/:bookingId/acknowledge", acknowledgeBooking);
router.put("/:bookingId/force-accept", acknowledgeBooking); // older admin screens
router.put("/:bookingId/decline", body(adminDeclineSchema), declineBooking);
router.put("/:bookingId/cancel", body(adminCancelSchema), cancelBooking);
router.post("/:bookingId/cancellation/preview", previewAdminCancellation);
router.patch("/:bookingId/commitment-events/:commitmentEventId", body(adminVerifyCommitmentSchema), verifyCommitmentEvent);
router.post("/:bookingId/lmc", body(adminLmcSchema), adminCreateLmc);
router.post("/:bookingId/fulfilment/milestone", body(adminFulfilmentMilestoneSchema), adminFulfilmentMilestone);
router.patch("/:bookingId/fulfilment/recovery", body(adminRecoveryOverlaySchema), adminRecoveryOverlay);
router.post("/:bookingId/failure/assess", body(adminFailureAssessSchema), assessVendorFailure);
router.post("/:bookingId/respond", body(adminRespondSchema), respondToRequests);
router.put("/:bookingId/details", body(adminChangeDetailsSchema), changeBookingDetails);
router.put("/:bookingId/reassign", body(adminReassignSchema), reassignBooking);
router.put("/:bookingId/complete", body(adminCompleteSchema), completeBooking);

// Event day
router.put("/:bookingId/event-day/ground-contact", body(adminGroundContactSchema), setGroundContact);
router.delete("/:bookingId/event-day/ground-contact", removeGroundContact);
router.post("/:bookingId/event-day/:step", body(adminEventDayStepSchema), eventDayStep);
router.post("/:bookingId/day-requests", body(adminDayRequestSchema), addDayRequest);
router.post(
  "/:bookingId/day-requests/:requestId/update",
  body(adminDayRequestUpdateSchema),
  updateDayRequest
);
router.put("/:bookingId/issues/:issueId", body(adminIssueUpdateSchema), updateIssue);

/**
 * @swagger
 * /api/admin/bookings/{bookingId}/extra-charges:
 *   post:
 *     summary: Raise an extra charge on the vendor's behalf
 *     description: >
 *       Same as the vendor's POST /api/bookings/{bookingId}/extra-charges
 *       (amount before GST; starts Pending, for the customer to approve),
 *       without the event-day window. The vendor is told.
 *     tags: [Admin Bookings]
 *     parameters:
 *       - { in: path, name: bookingId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, amount]
 *             properties:
 *               title: { type: string }
 *               reason: { type: string }
 *               amount: { type: number }
 *               proofPhotos: { type: array, items: { type: string, format: uri } }
 *               note: { type: string, description: "Kept on the charge's audit trail" }
 *               adminName: { type: string, description: "Who is acting (admin routes have no login yet)" }
 *     responses:
 *       201: { description: "{ success, data: booking detail, charge }" }
 *       400: { description: Validation failed, or the booking isn't Confirmed }
 *       404: { description: Booking not found }
 */
router.post("/:bookingId/extra-charges", body(adminRaiseExtraChargeSchema), raiseChargeAsAdmin);

/**
 * @swagger
 * /api/admin/bookings/{bookingId}/extra-charges/{chargeId}/approve:
 *   post:
 *     summary: Approve a charge for the customer (in person, or after checking a held one)
 *     description: >
 *       Pending or OnHold → Approved, with a required note saying how the
 *       customer agreed. Same money effect as the customer's own approval.
 *     tags: [Admin Bookings]
 *     parameters:
 *       - { in: path, name: bookingId, required: true, schema: { type: string } }
 *       - { in: path, name: chargeId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [note]
 *             properties:
 *               note: { type: string, minLength: 3 }
 *               adminName: { type: string }
 *     responses:
 *       200: { description: "{ success, data: booking detail, charge }" }
 *       404: { description: Booking or charge not found }
 *       409: { description: "CHARGE_NOT_OPEN or CHARGE_CHANGED" }
 */
router.post("/:bookingId/extra-charges/:chargeId/approve", body(adminExtraChargeDecisionSchema), approveChargeAsAdmin);

/**
 * @swagger
 * /api/admin/bookings/{bookingId}/extra-charges/{chargeId}/remove:
 *   post:
 *     summary: Remove a charge
 *     description: >
 *       Pending, OnHold, or Approved while its payment is still wholly
 *       unpaid — an approved one is taken back out of the total and the
 *       payment plan. A paid charge needs a refund instead (409 CHARGE_PAID).
 *       Note required.
 *     tags: [Admin Bookings]
 *     parameters:
 *       - { in: path, name: bookingId, required: true, schema: { type: string } }
 *       - { in: path, name: chargeId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [note]
 *             properties:
 *               note: { type: string, minLength: 3 }
 *               adminName: { type: string }
 *     responses:
 *       200: { description: "{ success, data: booking detail, charge }" }
 *       404: { description: Booking or charge not found }
 *       409: { description: "CHARGE_NOT_OPEN, CHARGE_PAID, CHARGE_PART_PAID or CHARGE_CHANGED" }
 */
router.post("/:bookingId/extra-charges/:chargeId/remove", body(adminExtraChargeDecisionSchema), removeChargeAsAdmin);

router.put("/:bookingId/assign-em", assignEmToBooking);
// The team processes a cancellation refund: { status: "started" | "completed", amount? }.
router.put("/:bookingId/refund", updateRefundStatus);
// Full admin edit — registered after the action routes above.
router.put("/:bookingId", body(adminUpdateBookingSchema), updateBooking);

export default router;
