import express from "express";
import {
  getBookings,
  getBookingDetail,
  getBookingGroup,
  cancelBooking,
  getCancellationPreview,
  getInvoicePdf,
  raiseIssue,
  acceptProposal,
  addCustomizeRequests,
  addDayRequest,
  previewCustomerLmc,
  submitCustomerLmc,
  acceptCustomerLmc,
} from "../controllers/customerBookingController.js";
import { protectCustomer } from "../middlewares/customerAuth.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import {
  bookingsQuerySchema,
  addCustomizeRequestsSchema,
  addDayRequestSchema,
  customerLmcPreviewSchema,
  customerLmcSubmitSchema,
} from "../validators/customerBookingValidators.js";
import { getBookingReview, submitBookingReview } from "../controllers/customerReviewController.js";
import { approveChargeAsCustomer } from "../controllers/extraChargeController.js";
import { approveExtraChargeSchema } from "../validators/extraChargeValidators.js";
import { submitReviewSchema } from "../validators/customerReviewValidators.js";

const router = express.Router();

/**
 * Mounted at /api/customer/bookings (src/routes/index.js) — Phase 5 Steps
 * 20-21. Distinct from the vendor's own /api/bookings (that vendor's
 * incoming bookings across all customers) — this is "my bookings" for one
 * authenticated customer, per the established namespace convention
 * documented in src/routes/index.js.
 */

/**
 * @swagger
 * /api/customer/bookings:
 *   get:
 *     summary: '"My Bookings" dashboard — active/past/cancelled tabs, search, sort'
 *     description: |
 *       One row per Booking (i.e. per vendor) — see the controller's own
 *       comment for why this can't yet group multiple vendors under one
 *       order-level card (PART 5 Flag #4, still open).
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: query
 *         name: tab
 *         schema: { type: string, enum: [active, past, cancelled], default: active }
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Matches bookingId, eventType, or vendor business name
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [newest, eventDate_asc, eventDate_desc, amount_desc], default: newest }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 50 }
 *     responses:
 *       200: { description: Paginated bookings for the requested tab, plus counts for all three tabs }
 */
router.get("/", protectCustomer, validateRequest(bookingsQuerySchema, "query"), getBookings);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}:
 *   get:
 *     summary: Expanded booking detail — Phase 5 Step 21
 *     description: |
 *       Accepts either the human-readable bookingId ("EVT...") or the
 *       MongoDB _id. Returns price breakdown, payment timeline,
 *       cancellation policy (fetched LIVE from the current package — not a
 *       locked snapshot, flagged in the response), and EM contact info
 *       (currently always unavailable — no EM/Admin system exists in this
 *       codebase yet, see info.txt PART 5 Flag #2).
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Full booking + priceBreakdown + paymentTimeline + cancellationPolicy + emContact }
 *       400: { description: Invalid bookingId }
 *       404: { description: Not found (or not owned by this customer) }
 */
router.get("/:bookingId", protectCustomer, getBookingDetail);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/group:
 *   get:
 *     summary: Every booking in this booking's event (one checkout = one event)
 *     description: |
 *       Bookings from one checkout share Booking.eventGroupId. A booking
 *       made outside checkout groups with the customer's other group-less
 *       bookings of the same event type on the same IST day. Each entry has
 *       the same shape as GET /{bookingId}; the opened booking is first.
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "{ eventGroupId, focalBookingId, bookings: [detail] }" }
 *       400: { description: Invalid bookingId }
 *       404: { description: Not found (or not owned by this customer) }
 */
router.get("/:bookingId/group", protectCustomer, getBookingGroup);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/cancel:
 *   post:
 *     summary: Cancel a booking — Phase 5 Step 23
 *     description: |
 *       Scoped to what's actually decided today (see info.txt): marks the
 *       booking Cancelled and returns a refund ESTIMATE (= totalReceived,
 *       everything paid so far) plus the raw cancellation policy text — it
 *       does NOT compute a real policy-based refund amount (the stored
 *       policy is freeform text, not structured rules), does NOT call
 *       Cashfree's refund API (no money actually moves here), and does NOT
 *       send any vendor/admin notification (no notification system exists
 *       in this codebase yet — logged server-side only).
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Booking cancelled — refundEstimate + cancellationPolicy returned }
 *       400: { description: Invalid bookingId }
 *       404: { description: Not found (or not owned by this customer) }
 *       409: { description: Booking is already Cancelled/Declined/Completed — cannot cancel }
 */
router.post("/:bookingId/cancel", protectCustomer, cancelBooking);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/cancellation-preview:
 *   get:
 *     summary: What cancelling would cost now (from the package's cancellation template), without cancelling
 *     tags: [Customer Bookings]
 *     responses:
 *       200: { description: "{ cancellable, terms: { policy, paid, refund, charges, teamDecides, freeUntil, freeNow, noRefundFrom, selfCancelUntil, canSelfCancel }, refund }" }
 */
router.get("/:bookingId/cancellation-preview", protectCustomer, getCancellationPreview);
router.post("/:bookingId/lmc/preview", protectCustomer, validateRequest(customerLmcPreviewSchema), previewCustomerLmc);
router.post("/:bookingId/lmc", protectCustomer, validateRequest(customerLmcSubmitSchema), submitCustomerLmc);
router.post("/:bookingId/lmc/:lmcId/accept", protectCustomer, acceptCustomerLmc);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/proposal/accept:
 *   post:
 *     summary: Accept the vendor's decisions on my requests (Review Proposal)
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Proposal accepted — proposalResponse returned }
 *       400: { description: Invalid bookingId }
 *       404: { description: Not found (or not owned by this customer) }
 *       409: { description: Booking is terminal, has no requests, or some are still Pending }
 */
router.post("/:bookingId/proposal/accept", protectCustomer, acceptProposal);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/customize-requests:
 *   post:
 *     summary: Send follow-up "Customize items" requests (Review Proposal → Still Needs Changes)
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [requests]
 *             properties:
 *               requests:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [setupId, itemId, requestType, label]
 *     responses:
 *       201: { description: Requests appended as Pending }
 *       400: { description: Invalid bookingId or request body }
 *       404: { description: Not found (or not owned by this customer) }
 *       409: { description: Booking is Declined/Cancelled/Completed }
 */
router.post(
  "/:bookingId/customize-requests",
  protectCustomer,
  validateRequest(addCustomizeRequestsSchema),
  addCustomizeRequests
);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/issues:
 *   post:
 *     summary: Raise an issue about my event
 *     description: >
 *       Allowed on a Confirmed or Completed booking until issueWindowClosesAt
 *       (48 hours after the event ends).
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [category, description]
 *             properties:
 *               category:
 *                 type: string
 *                 enum: [Booking, Items, Payment, PaymentMilestone, Application, Other]
 *               description: { type: string, maxLength: 2000 }
 *     responses:
 *       201: { description: Issue raised }
 *       400: { description: Invalid bookingId, category or description }
 *       404: { description: Not found (or not owned by this customer) }
 *       409: { description: Booking not confirmed/completed, or the issue window has closed }
 */
router.post("/:bookingId/issues", protectCustomer, raiseIssue);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/day-requests:
 *   post:
 *     summary: Ask the vendor for a change on the event day
 *     description: |
 *       Appends a Pending entry to the booking's dayRequests; the vendor
 *       answers it from the app with a message and/or photos, which moves
 *       it to Updated. Only on a Confirmed booking, and only on its event
 *       day (the event's IST calendar day, extended to the end of a slot
 *       that runs past midnight). No vendor notification is sent — no
 *       notification system exists yet.
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [text]
 *             properties:
 *               text: { type: string, minLength: 1, maxLength: 500 }
 *     responses:
 *       201: { description: 'Request sent — returns dayRequest (the new entry) and dayRequests (all of them)' }
 *       400: { description: Validation failed, invalid bookingId, or the booking is not Confirmed }
 *       404: { description: Not found (or not owned by this customer) }
 *       409: { description: Not the event day, or the booking's day-request limit (50) is reached }
 */
router.post("/:bookingId/day-requests", protectCustomer, validateRequest(addDayRequestSchema), addDayRequest);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/invoice:
 *   get:
 *     summary: Download this booking's invoice as a PDF — Phase 5 Step 24
 *     description: |
 *       ONE INVOICE PER BOOKING (per vendor) — see Invoice.js for why a
 *       consolidated multi-vendor invoice isn't built (open BRD question
 *       #6, and no cross-Booking groupId exists yet). Requires at least
 *       some payment received. Idempotent: the first call issues and
 *       freezes the invoice snapshot; later calls re-render that SAME
 *       snapshot — it is not automatically updated by payments made after
 *       the first call.
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: PDF file stream (application/pdf) }
 *       400: { description: Invalid bookingId, or no payment received yet }
 *       404: { description: Not found (or not owned by this customer) }
 */
router.get("/:bookingId/invoice", protectCustomer, getInvoicePdf);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/extra-charges/{chargeId}/approve:
 *   post:
 *     summary: Approve an event-day extra charge ("This looks right")
 *     description: >
 *       The customer's own booking only. `expectedTotal` is the total they
 *       were shown; if the charge's total no longer matches (the booking's
 *       GST changed), nothing is approved and the answer is 409
 *       AMOUNT_CHANGED with the current charge. Approving adds the charge's
 *       total to the booking and a payment for exactly that amount.
 *       "Something's not right" doesn't use this — it goes through the
 *       booking-help ticket (POST /api/customer/chat/booking-help with
 *       report.extraChargeId), which puts the charge on hold.
 *     tags: [Customer Bookings]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: bookingId, required: true, schema: { type: string } }
 *       - { in: path, name: chargeId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [expectedTotal]
 *             properties:
 *               expectedTotal: { type: number, example: 2832 }
 *     responses:
 *       200: { description: Approved; `charge` is the customer view of it }
 *       400: { description: Validation failed, or the booking isn't Confirmed }
 *       404: { description: Booking or charge not found }
 *       409: { description: "AMOUNT_CHANGED (with `charge` and `total`), CHARGE_NOT_OPEN (already decided/on hold), or CHARGE_CHANGED (changed meanwhile)" }
 */
router.post(
  "/:bookingId/extra-charges/:chargeId/approve",
  protectCustomer,
  validateRequest(approveExtraChargeSchema),
  approveChargeAsCustomer
);

/**
 * @swagger
 * /api/customer/bookings/{bookingId}/review:
 *   get:
 *     summary: Review state for this booking's event — what's reviewed, what still can be
 *     description: |
 *       The "Add a review" screen covers the whole event (every package
 *       booked for the same event type on the same day), opened from any
 *       one of its bookings. Returns the event-level review if one exists,
 *       whether the event can be reviewed yet, and per package: whether it
 *       is reviewable and the customer's existing review of it (one per
 *       package per customer, so it may come from an earlier booking).
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: 'eventKey + canReviewEvent + eventReview + packages[]' }
 *       400: { description: Invalid bookingId }
 *       404: { description: Not found (or not owned by this customer) }
 *   post:
 *     summary: Submit the event's reviews — event-level ratings and/or package ratings
 *     description: |
 *       Create-only. A package is reviewable once its booking is Completed,
 *       or Confirmed with the event date past. Validation is all or
 *       nothing: a package outside this event, not yet reviewable, or
 *       already reviewed fails the request before anything is written.
 *     tags: [Customer Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               event:
 *                 type: object
 *                 properties:
 *                   overallRating: { type: integer, minimum: 1, maximum: 5 }
 *                   supportRating: { type: integer, minimum: 1, maximum: 5 }
 *                   overallHighlights: { type: array, maxItems: 10, items: { type: string, maxLength: 60 } }
 *                   supportHighlights: { type: array, maxItems: 10, items: { type: string, maxLength: 60 } }
 *               packages:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [bookingId, rating]
 *                   properties:
 *                     bookingId: { type: string }
 *                     rating: { type: integer, minimum: 1, maximum: 5 }
 *                     comment: { type: string, maxLength: 2000 }
 *                     photos:
 *                       type: array
 *                       maxItems: 5
 *                       items: { type: string, format: uri, maxLength: 2000 }
 *                       description: Uploaded https URLs only — never a data:/base64 URI
 *     responses:
 *       201: { description: Saved — returns the updated review state (same shape as GET) }
 *       400: { description: Validation failed, invalid bookingId, or a package outside this event }
 *       404: { description: Not found (or not owned by this customer) }
 *       409: { description: Not reviewable yet, or already reviewed }
 */
router.get("/:bookingId/review", protectCustomer, getBookingReview);
router.post("/:bookingId/review", protectCustomer, validateRequest(submitReviewSchema), submitBookingReview);

export default router;
