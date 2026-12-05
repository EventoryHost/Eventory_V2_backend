import { z } from "zod";

/** GET /api/admin/payments/needs-settlement */
export const needsSettlementQuerySchema = z.object({
  status: z.enum(["open", "settled", "all"]).default("open"),
});

/** POST /api/admin/payments/:paymentId/settle */
export const settlePaymentSchema = z.object({
  /** Which item of a Combined payment (Booking.paymentMilestones[]._id). */
  milestoneId: z.string().trim().min(1).max(64).optional(),
  /** Booking _id, only to tell two items with one milestone id apart. */
  bookingId: z.string().trim().min(1).max(64).optional(),
  action: z.enum(["refunded", "credited_manually", "no_action"]),
  /** The Cashfree refund id, or where it was credited instead. */
  reference: z.string().trim().max(200).optional(),
  note: z.string().trim().min(3, "note is required — say what was done").max(1000),
  // Admin routes carry no login of their own yet, so who acted is what they say.
  adminName: z.string().trim().min(1).max(120).optional(),
});
