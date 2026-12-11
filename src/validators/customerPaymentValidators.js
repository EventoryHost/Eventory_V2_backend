import { z } from "zod";
import mongoose from "mongoose";

const validId = (label) =>
  z
    .string()
    .trim()
    .min(1, `${label} must be a valid id`);

export const createTokenPaymentSchema = z.object({
  checkoutSessionId: validId("checkoutSessionId"),
});

// Phase 5 Step 22 — pays one milestone of an existing Booking. milestoneId
// is the _id of one of that Booking's own paymentMilestones subdocuments
// (as returned in the booking-detail endpoint's paymentTimeline), not a
// milestone type string — avoids ambiguity if a booking somehow has more
// than one milestone of the same mapped type.
export const createMilestonePaymentSchema = z.object({
  bookingId: validId("bookingId"),
  milestoneId: validId("milestoneId"),
});

// Combined event payment (2026-12-03) — several milestones across one
// event's bookings in one order. Amounts are never taken from the client.
export const createEventMilestonePaymentSchema = z.object({
  bookingId: validId("bookingId"),
  milestones: z
    .array(z.object({ bookingId: validId("bookingId"), milestoneId: validId("milestoneId") }))
    .min(1, "Choose at least one payment")
    .max(50, "At most 50 milestones can be paid at once"),
  // The total the customer was shown. When sent and the stored milestones
  // now add up to something else (a vendor changed an amount after the page
  // loaded), the order is refused with 409 AMOUNT_CHANGED instead of
  // charging a figure the customer never saw. Optional for older clients.
  expectedAmount: z.number().positive().max(10_000_000).optional(),
});
