import express from "express";
const router = express.Router();
import {
  getEarningsOverview,
  getEarningsAnalytics,
  getUpcomingTransactions,
  getPaymentTimeline,
} from "../controllers/transactionController.js";

/**
 * @swagger
 * tags:
 *   name: Transactions
 *   description: |
 *     Vendor earnings dashboard and payment tracking. Provides revenue
 *     overview, analytics charts, upcoming payments, and per-booking
 *     payment timelines with milestone tracking.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     EarningsPayment:
 *       type: object
 *       properties:
 *         bookingId:
 *           type: string
 *           description: "Booking _id"
 *         bookingRef:
 *           type: string
 *           description: "Human-readable booking id"
 *         customerName:
 *           type: string
 *         eventDate:
 *           type: string
 *           format: date-time
 *         milestoneId:
 *           type: string
 *         title:
 *           type: string
 *           example: "Full payment"
 *         amount:
 *           type: number
 *         status:
 *           type: string
 *           enum: [Pending, PaymentDue]
 *           description: "Upcoming payments only"
 *         dueDate:
 *           type: string
 *           format: date-time
 *           description: "Upcoming payments only; the event date when the milestone has none"
 *         receivedDate:
 *           type: string
 *           format: date-time
 *           description: "Received payments only"
 */

// ============================================================
//  EARNINGS
// ============================================================

/**
 * @swagger
 * /api/transactions/vendor/{vendorId}/earnings:
 *   get:
 *     summary: Get vendor earnings overview
 *     description: |
 *       Built from the vendor's bookings: every payment milestone marked
 *       Received counts as revenue on its receivedDate.
 *
 *       Windows are IST-day aligned. `1W` is the last 7 days (7 daily bars),
 *       `1M` the last 30 days (5 bars of 6 days), `6M` and `1Y` the last 6 and
 *       12 calendar months including the current one (one bar per month).
 *       `percentageChange` compares with the window of the same shape just
 *       before it, and is null when that window had no revenue.
 *     tags: [Transactions]
 *     parameters:
 *       - in: path
 *         name: vendorId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [1W, 1M, 6M, 1Y]
 *           default: "1M"
 *     responses:
 *       200:
 *         description: Earnings overview
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: SUCCESS
 *                 period:
 *                   type: string
 *                 from:
 *                   type: string
 *                   format: date-time
 *                 to:
 *                   type: string
 *                   format: date-time
 *                 hasEarnings:
 *                   type: boolean
 *                   description: "Whether the vendor has ever received a payment or has one coming"
 *                 totalRevenue:
 *                   type: number
 *                 previousRevenue:
 *                   type: number
 *                 percentageChange:
 *                   type: number
 *                   nullable: true
 *                 availableToAccept:
 *                   type: number
 *                   description: "Total of booking requests still waiting for the vendor to accept"
 *                 dueAmount:
 *                   type: number
 *                   description: "Unpaid milestones on accepted bookings"
 *                 chart:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       start:
 *                         type: string
 *                         format: date-time
 *                       end:
 *                         type: string
 *                         format: date-time
 *                       amount:
 *                         type: number
 *                 received:
 *                   type: array
 *                   description: "Payments received in the window, newest first"
 *                   items:
 *                     $ref: '#/components/schemas/EarningsPayment'
 *                 upcoming:
 *                   type: array
 *                   description: "Unpaid milestones on accepted bookings, soonest due first"
 *                   items:
 *                     $ref: '#/components/schemas/EarningsPayment'
 *       404:
 *         description: Vendor not found
 *       500:
 *         description: Server error
 */
router.get("/vendor/:vendorId/earnings", getEarningsOverview);

/**
 * @swagger
 * /api/transactions/vendor/{vendorId}/analytics:
 *   get:
 *     summary: Get earnings chart data
 *     description: The `chart` buckets of the earnings overview for the same period.
 *     tags: [Transactions]
 *     parameters:
 *       - in: path
 *         name: vendorId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [1W, 1M, 6M, 1Y]
 *           default: "1M"
 *     responses:
 *       200:
 *         description: Chart buckets
 *       404:
 *         description: Vendor not found
 *       500:
 *         description: Server error
 */
router.get("/vendor/:vendorId/analytics", getEarningsAnalytics);

// ============================================================
//  TRANSACTION LISTING
// ============================================================

/**
 * @swagger
 * /api/transactions/vendor/{vendorId}/upcoming:
 *   get:
 *     summary: Get upcoming payments
 *     description: Unpaid milestones on the vendor's accepted bookings, soonest due first.
 *     tags: [Transactions]
 *     parameters:
 *       - in: path
 *         name: vendorId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *     responses:
 *       200:
 *         description: Upcoming payments
 *       404:
 *         description: Vendor not found
 *       500:
 *         description: Server error
 */
router.get("/vendor/:vendorId/upcoming", getUpcomingTransactions);

// ============================================================
//  PAYMENT TIMELINE
// ============================================================

/**
 * @swagger
 * /api/transactions/booking/{bookingId}/timeline:
 *   get:
 *     summary: Get payment timeline for a booking
 *     description: |
 *       Returns the full payment milestone timeline for a specific booking,
 *       including total amount, total received, next payment due, and all milestones.
 *     tags: [Transactions]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *         description: "MongoDB _id or human-readable bookingId (EVT...)"
 *     responses:
 *       200:
 *         description: Payment timeline
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: SUCCESS
 *                 bookingId:
 *                   type: string
 *                   example: "EVT20260615..."
 *                 customerName:
 *                   type: string
 *                 eventDate:
 *                   type: string
 *                   format: date
 *                 totalAmount:
 *                   type: number
 *                 totalReceived:
 *                   type: number
 *                 nextPaymentDue:
 *                   type: object
 *                   properties:
 *                     milestoneTitle:
 *                       type: string
 *                     amount:
 *                       type: number
 *                     dueDate:
 *                       type: string
 *                       format: date
 *                     status:
 *                       type: string
 *                 milestones:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       type:
 *                         type: string
 *                       amount:
 *                         type: number
 *                       dueDate:
 *                         type: string
 *                         format: date
 *                       status:
 *                         type: string
 *                       receivedDate:
 *                         type: string
 *                         format: date-time
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.get("/booking/:bookingId/timeline", getPaymentTimeline);

export default router;
