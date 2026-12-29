import { z } from "zod";
import { addCartItemSchema } from "./customerCartValidators.js";

const objectId = z.string().trim().regex(/^[0-9a-fA-F]{24}$/, "must be a valid id");

/**
 * POST /api/admin/carts/items — the customer's own add-to-cart body plus who
 * the cart belongs to. Event type, date, slot and location are required here
 * (optional for a customer browsing) because checkout won't pass without them
 * and the customer is sent straight to a cart that should be ready to pay.
 */
export const adminAddCartItemSchema = addCartItemSchema.extend({
  packageId: objectId,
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

export const cartServiceabilityQuerySchema = z.object({
  packageId: objectId,
  location: z.string().trim().max(300).optional(),
});

const day = z.iso.date("must be a date (YYYY-MM-DD)").optional();

export const cartHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(100).optional(),
  vendor: z.string().trim().max(100).optional(),
  addedBy: z.enum(["Admin", "Customer"]).optional(),
  dateFrom: day,
  dateTo: day,
  sortBy: z.enum(["createdAt", "eventDate"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
});
