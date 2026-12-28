import express from "express";
import { addItemToCustomerCart } from "../controllers/adminCartController.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import { adminAddCartItemSchema } from "../validators/adminCartValidators.js";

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
 *       400: { description: Validation failed, guest count out of range, or slot not available }
 *       404: { description: Package not found, not Live, or its vendor is hidden }
 *       409: { description: The customer's account is deactivated }
 */
router.post("/items", validateRequest(adminAddCartItemSchema), addItemToCustomerCart);

export default router;
