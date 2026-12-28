import { z } from "zod";
import { addCartItemSchema } from "./customerCartValidators.js";

/**
 * POST /api/admin/carts/items — the customer's own add-to-cart body plus who
 * the cart belongs to. Event type, date, slot and location are required here
 * (optional for a customer browsing) because checkout won't pass without them
 * and the customer is sent straight to a cart that should be ready to pay.
 */
export const adminAddCartItemSchema = addCartItemSchema.extend({
  packageId: z.string().trim().regex(/^[0-9a-fA-F]{24}$/, "must be a valid id"),
  customer: z.object({
    name: z.string().trim().min(1, "customer.name is required").max(200),
    phone: z
      .string()
      .trim()
      .refine((v) => v.replace(/\D/g, "").length >= 10, "customer.phone must be a 10-digit mobile number"),
    email: z.string().trim().max(320).nullish(),
  }),
  eventType: z.string().trim().min(1).max(100),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date (YYYY-MM-DD)")
    .pipe(z.coerce.date()),
  timeSlot: z.string().trim().regex(/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/, "must be HH:MM - HH:MM"),
  location: z.string().trim().min(1).max(300),
});
