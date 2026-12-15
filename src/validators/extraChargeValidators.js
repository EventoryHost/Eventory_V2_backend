import { z } from "zod";
import { EXTRA_CHARGE_STATUSES, MAX_EXTRA_CHARGE_PHOTOS } from "../models/Booking.js";

/**
 * Request bodies for event-day extra charges (services/extraChargeService.js).
 * Amounts are rupees, at most two decimals.
 */

// The most one charge can be — a guard against a mistyped extra zero, not a
// business limit. Bigger changes go through Eventory as a repricing.
export const MAX_EXTRA_CHARGE_AMOUNT = 500000;

const rupees = (label, max) =>
  z
    .number({ message: `${label} must be a number` })
    .finite()
    .positive(`${label} must be more than zero`)
    .max(max, `${label} can be at most ${max}`)
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, `${label} can have at most two decimals`);

const photoUrl = z
  .string()
  .trim()
  .url("each proof photo must be a URL")
  .max(500)
  .refine((u) => u.startsWith("https://"), "proof photos must be https URLs (upload them first)");

const charge = {
  /** What it is, as the customer will read it: "Extra balloon photo wall". */
  title: z.string().trim().min(2, "title is required").max(80),
  /** Why: "You asked for a balloon wall near the stage for photos." */
  reason: z.string().trim().max(500).optional(),
  /** The vendor's price BEFORE GST. GST is added at the booking's rate. */
  amount: rupees("amount", MAX_EXTRA_CHARGE_AMOUNT),
  proofPhotos: z.array(photoUrl).max(MAX_EXTRA_CHARGE_PHOTOS).optional(),
};

export const raiseExtraChargeSchema = z.object(charge);

export const withdrawExtraChargeSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

/** The customer's "This looks right": the total they were shown. */
export const approveExtraChargeSchema = z.object({
  expectedTotal: rupees("expectedTotal", 10_000_000),
});

// Admin routes carry no login yet, so who acted is what they say.
const adminName = z.string().trim().min(1).max(120).optional();

export const adminRaiseExtraChargeSchema = z.object({
  ...charge,
  note: z.string().trim().max(1000).optional(),
  adminName,
});

/** Approve (in person, or after checking a held charge) / remove: always with a note. */
export const adminExtraChargeDecisionSchema = z.object({
  note: z.string().trim().min(3, "note is required — say how and why").max(1000),
  adminName,
});

export const extraChargeQueueQuerySchema = z.object({
  status: z.enum(EXTRA_CHARGE_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
