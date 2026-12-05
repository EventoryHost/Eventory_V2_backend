import express from "express";
import { listNeedsSettlement, settlePayment } from "../controllers/adminPaymentController.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import { needsSettlementQuerySchema, settlePaymentSchema } from "../validators/adminPaymentValidators.js";

const router = express.Router();

/**
 * @swagger
 * /api/admin/payments/needs-settlement:
 *   get:
 *     summary: Customer payments that could not be credited (double payments)
 *     description: >
 *       Paid orders the system could not credit to an instalment, one row per
 *       amount. `already_paid` = the instalment was already paid by another
 *       order, so the customer paid twice and is owed `amount` back.
 *       `missing` = the booking or instalment no longer exists. `error` =
 *       crediting failed; check the booking before refunding. `owed` sums
 *       the unsettled rows.
 *     tags: [Admin Payments]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [open, settled, all], default: open } }
 *     responses:
 *       200: { description: "{ success, data: [{ paymentId, cfOrderId, paymentType, customerId, paidAt, bookingId, bookingObjectId, milestoneId, title, amount, outcome, settlement, milestone }], total, owed }" }
 */
router.get("/needs-settlement", validateRequest(needsSettlementQuerySchema, "query"), listNeedsSettlement);

/**
 * @swagger
 * /api/admin/payments/{paymentId}/settle:
 *   post:
 *     summary: Record how an uncredited payment was settled
 *     description: >
 *       Records what the team did (refund made in Cashfree, credited by hand,
 *       or nothing owed). No money moves. Written once per amount.
 *     tags: [Admin Payments]
 *     parameters:
 *       - { in: path, name: paymentId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [action, note]
 *             properties:
 *               milestoneId: { type: string, description: "Required for a Combined payment: which item" }
 *               bookingId: { type: string, description: "Booking _id, only if two items share a milestoneId" }
 *               action: { type: string, enum: [refunded, credited_manually, no_action] }
 *               reference: { type: string, description: "Cashfree refund id, or where it was credited" }
 *               note: { type: string }
 *               adminName: { type: string }
 *     responses:
 *       200: { description: "{ success, data: the payment's rows }" }
 *       400: { description: Validation failed / milestoneId missing }
 *       404: { description: Payment or item not found }
 *       409: { description: "ALREADY_SETTLED, or NOTHING_TO_SETTLE (it was credited normally)" }
 */
router.post("/:paymentId/settle", validateRequest(settlePaymentSchema, "body"), settlePayment);

export default router;
