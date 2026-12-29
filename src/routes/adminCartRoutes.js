import express from "express";
import { addItemToCustomerCart, getCartServiceability, listCartHistory } from "../controllers/adminCartController.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import { adminAddCartItemSchema, cartHistoryQuerySchema, cartServiceabilityQuerySchema } from "../validators/adminCartValidators.js";

const router = express.Router();

/**
 * @swagger
 * /api/admin/carts/items:
 *   post:
 *     summary: Add a package to a customer's cart
 *     description: >
 *       Finds the customer by mobile number (or opens an account) and adds the
 *       package to their cart. The package must be Live and the slot one it
 *       offers on that date. `price` is what the customer's cart shows.
 *     tags: [Admin Carts]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [customer, packageId, eventType, date, timeSlot, location]
 *             properties:
 *               customer:
 *                 type: object
 *                 required: [name, phone]
 *                 properties: { name: { type: string }, phone: { type: string }, email: { type: string } }
 *               packageId: { type: string }
 *               eventType: { type: string }
 *               date: { type: string, format: date }
 *               timeSlot: { type: string, example: "09:00 - 12:00" }
 *               guests: { type: integer }
 *               location: { type: string }
 *               specialRequest: { type: string, maxLength: 500 }
 *               selectedAddOns: { type: array, items: { type: object } }
 *     responses:
 *       201: { description: "{ success, data: { itemId, cartItemCount, customer, package, eventDetails, addOns, price } }" }
 *       400: { description: "Validation failed, guest count out of range, slot not available, or location not served by the vendor" }
 *       404: { description: Package not found, not Live, or its vendor is hidden }
 *       409: { description: The customer's account is deactivated }
 */
router.post("/items", validateRequest(adminAddCartItemSchema), addItemToCustomerCart);

/**
 * @swagger
 * /api/admin/carts/history:
 *   get:
 *     summary: Every package added to a customer's cart
 *     description: >
 *       Kept after the item is removed. Guest carts appear once the guest logs
 *       in. `inCart` and `bookingId` say what became of the item; the other
 *       values are as they were when it was added. dateFrom/dateTo filter the event date.
 *     tags: [Admin Carts]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 100 } }
 *       - { in: query, name: search, description: "Customer name, phone, email or package name", schema: { type: string } }
 *       - { in: query, name: vendor, description: "Vendor name or id", schema: { type: string } }
 *       - { in: query, name: addedBy, schema: { type: string, enum: [Admin, Customer] } }
 *       - { in: query, name: dateFrom, schema: { type: string, format: date } }
 *       - { in: query, name: dateTo, schema: { type: string, format: date } }
 *       - { in: query, name: sortBy, schema: { type: string, enum: [createdAt, eventDate] } }
 *       - { in: query, name: sortOrder, schema: { type: string, enum: [asc, desc] } }
 *     responses:
 *       200: { description: "{ success, data, pagination }" }
 */
router.get("/history", validateRequest(cartHistoryQuerySchema, "query"), listCartHistory);

/**
 * @swagger
 * /api/admin/carts/serviceability:
 *   get:
 *     summary: Areas a package's vendor serves, and whether a location is one of them
 *     tags: [Admin Carts]
 *     parameters:
 *       - { in: query, name: packageId, required: true, schema: { type: string } }
 *       - { in: query, name: location, schema: { type: string } }
 *     responses:
 *       200: { description: "{ success, data: { areas: [{ area, sublocalities }], check: { serviceable, reason, basis, message } | null } }" }
 */
router.get("/serviceability", validateRequest(cartServiceabilityQuerySchema, "query"), getCartServiceability);

export default router;
