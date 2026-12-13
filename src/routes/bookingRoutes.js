import express from "express";
const router = express.Router();
import {
  createBooking,
  getVendorBookings,
  getBookingById,
  acceptBooking,
  declineBooking,
  cancelBooking,
  requestPackageChanges,
  updateBooking,
  updatePaymentMilestones,
  markBookingSeen,
  raiseVendorBookingIssue,
  completeBooking,
  submitCommitmentEvent,
} from "../controllers/bookingController.js";
import {
  checkIn,
  completeSetup,
  requestPayment,
  deferPayment,
  completeTeardown,
  setGroundContact,
  removeGroundContact,
  updateDayRequest,
  recordMilestone,
  flagAtRisk,
} from "../controllers/eventDayController.js";
import { raiseVendorCharge, withdrawVendorCharge } from "../controllers/extraChargeController.js";
import { requireVendor, ownerOfBooking, ownerOfVendorParam } from "../middlewares/vendorAuth.js";

// The vendor's token, and that it's their booking / their own id. Follows
// VENDOR_AUTH_MODE (report by default: logged, not refused). The vendor app
// sends the token on every call; the web dashboard does too from 2026-12-05.
const ownsBooking = requireVendor(ownerOfBooking);
const ownsVendorId = requireVendor(ownerOfVendorParam);
import { validateRequest } from "../middlewares/validateRequest.js";
import { raiseExtraChargeSchema, withdrawExtraChargeSchema } from "../validators/extraChargeValidators.js";

/**
 * @swagger
 * tags:
 *   name: Bookings
 *   description: |
 *     Vendor booking management — create bookings, accept/decline, cancel,
 *     negotiate package changes, price them, and manage payment milestones.
 *     Each booking captures a customer's reservation of a vendor's package for
 *     a specific event date, together with an immutable snapshot of that
 *     package as it was sold.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     ChangeRequest:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         changeType:
 *           type: string
 *           enum: [Add, Remove]
 *         itemKind:
 *           type: string
 *           enum: [Item, Addon]
 *         category:
 *           type: string
 *           example: "Performance Type"
 *         item:
 *           type: string
 *           example: "Live Mixing Set"
 *         qty:
 *           type: number
 *         status:
 *           type: string
 *           enum: [Pending, Accepted, Rejected]
 *         requestedAt:
 *           type: string
 *           format: date-time
 *         respondedAt:
 *           type: string
 *           format: date-time
 *     CustomizeRequest:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         setupId:
 *           type: string
 *         itemId:
 *           type: string
 *           description: Locates the item inside packageSnapshot.deliverables.
 *         requestType:
 *           type: string
 *           enum: [change, add, remove]
 *         label:
 *           type: string
 *           example: "Fairy Lights"
 *         quantity:
 *           type: number
 *           nullable: true
 *         type:
 *           type: string
 *           nullable: true
 *         colours:
 *           type: array
 *           items:
 *             type: string
 *         volume:
 *           type: string
 *           nullable: true
 *         status:
 *           type: string
 *           enum: [Pending, Accepted, Rejected]
 *     GroundStaff:
 *       type: object
 *       nullable: true
 *       description: |
 *         The vendor's on-ground contact for the event day. null until one
 *         is assigned. `code` keys the public read-only page; it is
 *         regenerated whenever the contact is replaced.
 *       properties:
 *         name:
 *           type: string
 *           maxLength: 60
 *         phone:
 *           type: string
 *           example: "+919876543210"
 *         code:
 *           type: string
 *           example: "q3Zr8LwT0aE"
 *         link:
 *           type: string
 *           description: Derived, never stored — PUBLIC_WEB_URL (default https://eventory.in) + "/g/" + code.
 *           example: "https://eventory.in/g/q3Zr8LwT0aE"
 *         assignedAt:
 *           type: string
 *           format: date-time
 *     DayRequest:
 *       type: object
 *       description: A change the customer asked for on the event day.
 *       properties:
 *         _id:
 *           type: string
 *         text:
 *           type: string
 *           maxLength: 500
 *         addedAt:
 *           type: string
 *           format: date-time
 *         status:
 *           type: string
 *           enum: [Pending, Updated]
 *         update:
 *           type: object
 *           nullable: true
 *           description: The vendor's latest answer; null while Pending.
 *           properties:
 *             message:
 *               type: string
 *               nullable: true
 *             photos:
 *               type: array
 *               items:
 *                 type: string
 *             sentAt:
 *               type: string
 *               format: date-time
 *     PricingBreakdown:
 *       type: object
 *       description: |
 *         Derived, never stored — the signed, rendered form of `pricing`.
 *         Rows that come to zero are omitted.
 *       properties:
 *         originalPackagePrice:
 *           type: number
 *         additions:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               key:
 *                 type: string
 *                 enum: [itemsAdded, addonsAdded, additionalCharges]
 *               label:
 *                 type: string
 *               amount:
 *                 type: number
 *         deductions:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               key:
 *                 type: string
 *                 enum: [itemsRemoved, addonsRemoved, discountAllowed]
 *               label:
 *                 type: string
 *               amount:
 *                 type: number
 *                 description: Negative.
 *         subtotal:
 *           type: number
 *         tax:
 *           type: object
 *           properties:
 *             label:
 *               type: string
 *               example: "Taxes (18% GST)"
 *             ratePct:
 *               type: number
 *             amount:
 *               type: number
 *         finalAmount:
 *           type: number
 *     Booking:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         bookingId:
 *           type: string
 *           description: "Human-readable ID, e.g. EVT20260615..."
 *         vendorId:
 *           type: string
 *         packageId:
 *           type: string
 *         customer:
 *           type: object
 *           properties:
 *             name:
 *               type: string
 *             phone:
 *               type: string
 *             email:
 *               type: string
 *         eventType:
 *           type: string
 *         eventDate:
 *           type: string
 *           format: date
 *         guestRange:
 *           type: object
 *           properties:
 *             min:
 *               type: number
 *             max:
 *               type: number
 *         location:
 *           type: string
 *         mapLink:
 *           type: string
 *           description: "Map deep-link backing the 'See on map' action"
 *         startTime:
 *           type: string
 *         endTime:
 *           type: string
 *         packageSnapshot:
 *           type: object
 *           description: |
 *             The package as sold. Immutable — a vendor editing the underlying
 *             Package later does not change past bookings.
 *           properties:
 *             name:
 *               type: string
 *             price:
 *               type: number
 *             image:
 *               type: string
 *             vendorType:
 *               type: string
 *             variantType:
 *               type: string
 *             deliverables:
 *               type: object
 *               description: |
 *                 The vendor-type-specific step-2 payload — `spaces` +
 *                 `inHouseServices` for venues, `items` + `equipments` for DJs,
 *                 `setups` for decorators, `menus` for caterers,
 *                 `packageItems` for PAV — plus `addOns`, `included` and
 *                 `notIncluded`. Backs "What You'll Deliver".
 *         paymentType:
 *           type: string
 *           enum: [FreeBooking, AdvancePaid, FullPaid]
 *         status:
 *           type: string
 *           enum: [NewBooking, Viewed, InDiscussion, Confirmed, Declined, Cancelled, Completed]
 *         respondByAt:
 *           type: string
 *           format: date-time
 *         confirmedAt:
 *           type: string
 *           format: date-time
 *         declinedAt:
 *           type: string
 *           format: date-time
 *         declineReason:
 *           type: string
 *         cancelledAt:
 *           type: string
 *           format: date-time
 *         cancelledBy:
 *           type: string
 *           enum: [Vendor, Customer]
 *         cancellationReason:
 *           type: string
 *         changeRequests:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/ChangeRequest'
 *         customizeRequests:
 *           type: array
 *           description: |
 *             The customer's per-item customization requests from the PDP
 *             "Customize items" flow, carried through cart -> checkout
 *             unchanged. Separate from `changeRequests`: these name an item
 *             INSIDE a setup and can ask to change it, not only add or
 *             remove it. The vendor decides each one via `PUT /api/bookings/
 *             {bookingId}`; deciding one does not reprice anything by itself.
 *           items:
 *             $ref: '#/components/schemas/CustomizeRequest'
 *         pricing:
 *           type: object
 *           description: |
 *             Vendor-authored inputs the breakdown is derived from — one
 *             cumulative figure per row, all positive magnitudes.
 *           properties:
 *             basePrice:
 *               type: number
 *               description: Overrides packageSnapshot.price when negotiated separately.
 *             itemsAdded:
 *               type: number
 *             addonsAdded:
 *               type: number
 *             itemsRemoved:
 *               type: number
 *             addonsRemoved:
 *               type: number
 *             additionalCharges:
 *               type: number
 *               description: Last-moment extras, shown as their own row and merged into the final unpaid milestone.
 *             additionalChargesLabel:
 *               type: string
 *             discountAmount:
 *               type: number
 *             discountLabel:
 *               type: string
 *             taxRatePct:
 *               type: number
 *             taxLabel:
 *               type: string
 *         pricingBreakdown:
 *           $ref: '#/components/schemas/PricingBreakdown'
 *         paymentMilestones:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *                 example: "Token"
 *               percentage:
 *                 type: number
 *                 example: 20
 *               amount:
 *                 type: number
 *               dueDate:
 *                 type: string
 *                 format: date
 *               status:
 *                 type: string
 *                 enum: [Pending, PaymentDue, Received]
 *               receivedDate:
 *                 type: string
 *                 format: date-time
 *         totalAmount:
 *           type: number
 *           description: Derived — mirrors pricingBreakdown.finalAmount.
 *         totalReceived:
 *           type: number
 *         notes:
 *           type: string
 *           description: The customer's note to this vendor ("Customer Note").
 *         eventNote:
 *           type: string
 *           nullable: true
 *           description: |
 *             The customer's note about the event itself, shown separately
 *             from `notes` on the vendor's details screen. Nothing writes it
 *             yet — no cart/checkout field maps to it — so it is null on
 *             every booking until a customer-side flow produces one.
 *         calendarNote:
 *           type: string
 *         checkedInAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *           description: Event day — the vendor checked in at the venue.
 *         setupPhotos:
 *           type: array
 *           maxItems: 10
 *           items:
 *             type: string
 *           description: Event day — proof-of-setup photo URLs.
 *         setupCompletedAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *         paymentRequestedAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *           description: Event day — the vendor's latest ask for the balance.
 *         paymentDeferredAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *           description: Event day — the vendor chose "Collect later".
 *         teardownCompletedAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *         groundStaff:
 *           $ref: '#/components/schemas/GroundStaff'
 *         dayRequests:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/DayRequest'
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 */

// ============================================================
//  BOOKING CRUD
// ============================================================

/**
 * @swagger
 * /api/bookings/vendor/{vendorId}:
 *   post:
 *     summary: Create a new booking
 *     description: |
 *       Creates a booking for the vendor's package and snapshots that package —
 *       name, price, media and the full per-vendor-type deliverables list — so
 *       later edits to the package never rewrite what this customer was sold.
 *       Checks for date conflicts with other bookings or calendar blocks.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: vendorId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [customer, packageId, eventDate, startTime, endTime, paymentType]
 *             properties:
 *               customer:
 *                 type: object
 *                 required: [name]
 *                 properties:
 *                   name:
 *                     type: string
 *                     example: "Rahul Sharma"
 *                   phone:
 *                     type: string
 *                     example: "9876543210"
 *                   email:
 *                     type: string
 *               packageId:
 *                 type: string
 *                 example: "664a1b2c3d4e5f6a7b8c9d0e"
 *               eventType:
 *                 type: string
 *                 example: "Corporate Party"
 *               eventDate:
 *                 type: string
 *                 format: date
 *                 example: "2026-10-16"
 *               guestRange:
 *                 type: object
 *                 properties:
 *                   min:
 *                     type: number
 *                     example: 240
 *                   max:
 *                     type: number
 *                     example: 300
 *               location:
 *                 type: string
 *                 example: "Grand Hyatt Ballroom"
 *               mapLink:
 *                 type: string
 *                 example: "https://maps.google.com/?q=Grand+Hyatt+Ballroom"
 *               startTime:
 *                 type: string
 *                 example: "4:00 PM"
 *               endTime:
 *                 type: string
 *                 example: "8:00 PM"
 *               paymentType:
 *                 type: string
 *                 enum: [FreeBooking, AdvancePaid, FullPaid]
 *                 example: "FreeBooking"
 *               respondByAt:
 *                 type: string
 *                 format: date-time
 *                 description: Defaults to 24 hours from creation.
 *               basePrice:
 *                 type: number
 *                 description: Overrides the package price when negotiated separately.
 *               taxRatePct:
 *                 type: number
 *                 default: 18
 *               paymentMilestones:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     title:
 *                       type: string
 *                       example: "Token"
 *                     percentage:
 *                       type: number
 *                     amount:
 *                       type: number
 *                     dueDate:
 *                       type: string
 *                       format: date
 *               notes:
 *                 type: string
 *               calendarNote:
 *                 type: string
 *     responses:
 *       201:
 *         description: Booking created
 *       400:
 *         description: Validation failed
 *       404:
 *         description: Vendor or package not found
 *       500:
 *         description: Server error
 */
router.post("/vendor/:vendorId", ownsVendorId, createBooking);

/**
 * @swagger
 * /api/bookings/vendor/{vendorId}:
 *   get:
 *     summary: Get vendor bookings (filtered, paginated)
 *     description: |
 *       Returns a paginated list of bookings for the vendor. Each booking is
 *       annotated with a `conflictDetected` flag and its derived
 *       `pricingBreakdown`.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: vendorId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [NewBooking, Viewed, InDiscussion, Confirmed, Declined, Cancelled, Completed]
 *       - in: query
 *         name: paymentType
 *         schema:
 *           type: string
 *           enum: [FreeBooking, AdvancePaid, FullPaid]
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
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
 *         description: Bookings retrieved
 *       404:
 *         description: Vendor not found
 *       500:
 *         description: Server error
 */
router.get("/vendor/:vendorId", ownsVendorId, getVendorBookings);

/**
 * @swagger
 * /api/bookings/{bookingId}:
 *   get:
 *     summary: Get a single booking by ID
 *     description: |
 *       Supports both MongoDB _id and human-readable bookingId (EVT...).
 *       Returns the package snapshot, every change request and the derived
 *       pricing breakdown.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Booking found
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.get("/:bookingId", ownsBooking, getBookingById);

// ============================================================
//  STATUS TRANSITIONS
// ============================================================

/**
 * @swagger
 * /api/bookings/{bookingId}/accept:
 *   put:
 *     summary: Accept a booking
 *     description: |
 *       Sets booking status to "Confirmed". Allowed from NewBooking, Viewed or
 *       InDiscussion. Updates the package's availabilityCalendar to "Booked"
 *       for the event date.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Booking accepted
 *       400:
 *         description: Booking already resolved
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.put("/:bookingId/accept", ownsBooking, acceptBooking);

/**
 * @swagger
 * /api/bookings/{bookingId}/decline:
 *   put:
 *     summary: Decline a booking
 *     description: |
 *       Sets booking status to "Declined" and records when and why. Allowed
 *       from NewBooking, Viewed or InDiscussion.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *                 example: "Already booked for that date"
 *     responses:
 *       200:
 *         description: Booking declined
 *       400:
 *         description: Booking already resolved
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.put("/:bookingId/decline", ownsBooking, declineBooking);

/**
 * @swagger
 * /api/bookings/{bookingId}/cancel:
 *   put:
 *     summary: Cancel a booking
 *     description: |
 *       Sets booking status to "Cancelled" and records who cancelled it and
 *       why. If the booking was Confirmed, reverts the package availability to
 *       "Available".
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               cancelledBy:
 *                 type: string
 *                 enum: [Vendor, Customer]
 *                 default: Vendor
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Booking cancelled
 *       400:
 *         description: Cannot cancel booking with current status
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.put("/:bookingId/cancel", ownsBooking, cancelBooking);
router.post("/:bookingId/commitment-events", ownsBooking, submitCommitmentEvent);

// ============================================================
//  PACKAGE CHANGE REQUESTS
// ============================================================

/**
 * @swagger
 * /api/bookings/{bookingId}/change-requests:
 *   post:
 *     summary: Submit the customer's requested package changes
 *     description: |
 *       The customer asks for items to be added to or removed from the booked
 *       package. Each change names a `category` and the `item` within it — a
 *       caterer's "Cuisine: North Indian", a DJ's "Equipment: Par Lights".
 *
 *       Requests land as Pending and do not affect the price until the vendor
 *       accepts them. A pre-acceptance booking moves to "InDiscussion".
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [changes]
 *             properties:
 *               changes:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [changeType, category, item]
 *                   properties:
 *                     changeType:
 *                       type: string
 *                       enum: [Add, Remove]
 *                     itemKind:
 *                       type: string
 *                       enum: [Item, Addon]
 *                     category:
 *                       type: string
 *                       example: "Cuisine"
 *                     item:
 *                       type: string
 *                       example: "North Indian"
 *                     qty:
 *                       type: number
 *                       default: 1
 *     responses:
 *       201:
 *         description: Change requests submitted
 *       400:
 *         description: Validation failed, unresolvable path, or booking already resolved
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.post("/:bookingId/change-requests", ownsBooking, requestPackageChanges);

/**
 * @swagger
 * /api/bookings/{bookingId}:
 *   put:
 *     summary: Apply the vendor's edits to a booking
 *     description: |
 *       Everything the vendor changes on the booking details screen is saved in
 *       one call — the decision on each change request, the pricing rows, the
 *       payment plan and the calendar note. Every field is optional; send only
 *       what changed.
 *
 *       Decisions and the price they were agreed at land together, so a
 *       half-applied edit is not reachable. Milestones already marked Received
 *       are preserved and any incoming `Received` is coerced down — editing the
 *       plan never marks money as received. `totalAmount` and the pricing
 *       breakdown are re-derived.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               changeRequests:
 *                 type: array
 *                 description: The vendor's decision on each request, by id.
 *                 items:
 *                   type: object
 *                   required: [id]
 *                   properties:
 *                     id:
 *                       type: string
 *                     status:
 *                       type: string
 *                       enum: [Pending, Accepted, Rejected]
 *                     qty:
 *                       type: number
 *               customizeRequests:
 *                 type: array
 *                 description: |
 *                   The vendor's decision on each per-item customization
 *                   request, by id. Only the status moves — the request body
 *                   is the customer's and is never edited here.
 *                 items:
 *                   type: object
 *                   required: [id]
 *                   properties:
 *                     id:
 *                       type: string
 *                     status:
 *                       type: string
 *                       enum: [Pending, Accepted, Rejected]
 *               pricing:
 *                 type: object
 *                 properties:
 *                   basePrice:
 *                     type: number
 *                   itemsAdded:
 *                     type: number
 *                   addonsAdded:
 *                     type: number
 *                   itemsRemoved:
 *                     type: number
 *                   addonsRemoved:
 *                     type: number
 *                   additionalCharges:
 *                     type: number
 *                     description: Without paymentMilestones in the same body, the change (tax included) is added to the final unpaid milestone.
 *                   additionalChargesLabel:
 *                     type: string
 *                   discountAmount:
 *                     type: number
 *                   discountLabel:
 *                     type: string
 *                   taxRatePct:
 *                     type: number
 *               paymentMilestones:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [title, amount]
 *                   properties:
 *                     title:
 *                       type: string
 *                     percentage:
 *                       type: number
 *                     amount:
 *                       type: number
 *                     dueDate:
 *                       type: string
 *                       format: date
 *                     status:
 *                       type: string
 *                       enum: [Pending, PaymentDue]
 *               calendarNote:
 *                 type: string
 *               customAddOns:
 *                 type: array
 *                 description: |
 *                   The full list of add-ons the vendor added to this booking.
 *                   Replaces the stored list; send an entry's id to keep it.
 *                   Prices are not added to the total here — the vendor carries
 *                   them on pricing.addonsAdded in the same request.
 *                 items:
 *                   type: object
 *                   required: [name]
 *                   properties:
 *                     id:
 *                       type: string
 *                     name:
 *                       type: string
 *                     addOnType:
 *                       type: string
 *                     category:
 *                       type: string
 *                     subCategory:
 *                       type: string
 *                     price:
 *                       type: number
 *                     billingUnit:
 *                       type: string
 *                     quantity:
 *                       type: integer
 *                     image:
 *                       type: string
 *                     details:
 *                       type: object
 *                       description: The add-on as the vendor's package add-on form produced it.
 *               confirm:
 *                 type: boolean
 *                 description: |
 *                   Makes the vendor's answer final: saves the decisions above
 *                   and confirms the booking in the same request, as
 *                   PUT /:bookingId/accept would. Only for NewBooking, Viewed
 *                   or InDiscussion, and only once no request is left Pending.
 *     responses:
 *       200:
 *         description: Booking updated (or confirmed, with `confirm`)
 *       400:
 *         description: Validation failed, or booking already resolved
 *       409:
 *         description: confirm sent while a request is still Pending
 *       404:
 *         description: Booking or change request not found
 *       500:
 *         description: Server error
 */
router.put("/:bookingId", ownsBooking, updateBooking);

/**
 * @swagger
 * /api/bookings/{bookingId}/payment-milestones:
 *   put:
 *     summary: Re-plan the payment milestones still owed on a booking
 *     description: >
 *       Replaces every milestone that is not yet Received. Received milestones
 *       are kept as stored. Amounts are resolved server-side by splitting the
 *       outstanding balance across the pending milestones by their percentage,
 *       so the plan always sums to the booking total. Due dates are required
 *       and may not be in the past.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [milestones]
 *             properties:
 *               milestones:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [title, percentage, dueDate]
 *                   properties:
 *                     id:
 *                       type: string
 *                     title:
 *                       type: string
 *                     percentage:
 *                       type: number
 *                     dueDate:
 *                       type: string
 *                       format: date-time
 *     responses:
 *       200:
 *         description: Payment milestones updated
 *       400:
 *         description: Validation failed, or booking already resolved
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.put("/:bookingId/payment-milestones", ownsBooking, updatePaymentMilestones);

/**
 * @swagger
 * /api/bookings/{bookingId}/seen:
 *   put:
 *     summary: Record that the vendor has opened a booking
 *     description: >
 *       Sets vendorSeenAt, which clears the booking's unread state on the
 *       vendor's list until the customer next acts on it
 *       (lastCustomerActivityAt). The first call on a NewBooking also moves
 *       it to Viewed and stamps viewedAt.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Booking marked as seen }
 *       404: { description: Booking not found }
 */
router.put("/:bookingId/seen", ownsBooking, markBookingSeen);

/**
 * @swagger
 * /api/bookings/{bookingId}/complete:
 *   put:
 *     summary: Mark a confirmed, fully paid booking as completed
 *     description: >
 *       Allowed only on a Confirmed booking whose payment milestones are all
 *       Received (or, with no schedule, whose total has been received).
 *       Completed is terminal; completedAt is stamped automatically and the
 *       customer sees the booking under their past bookings.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Booking completed }
 *       400: { description: Booking is not Confirmed }
 *       404: { description: Booking not found }
 *       409: { description: Final payment not yet received }
 */
router.put("/:bookingId/complete", ownsBooking, completeBooking);

/**
 * @swagger
 * /api/bookings/{bookingId}/issues:
 *   post:
 *     summary: Raise an issue about a booking's event (vendor)
 *     description: >
 *       Allowed on a Confirmed or Completed booking until issueWindowClosesAt
 *       (48 hours after the event ends). The issue starts Open.
 *     tags: [Bookings]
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
 *       400: { description: Invalid category or description }
 *       404: { description: Booking not found }
 *       409: { description: Booking not confirmed/completed, or the issue window has closed }
 */
router.post("/:bookingId/issues", ownsBooking, raiseVendorBookingIssue);

// ============================================================
//  EVENT DAY
// ============================================================
// Shared rules: the booking must be Confirmed (400 otherwise); a step taken
// out of order is a 409. Every success returns the updated booking.

/**
 * @swagger
 * /api/bookings/{bookingId}/event-day/check-in:
 *   post:
 *     summary: Check in at the venue
 *     description: >
 *       Stamps checkedInAt. Only on the event day — the event's IST calendar
 *       day, extended to the end of a slot that runs past midnight — and
 *       only once. Every later event-day step requires it.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Checked in }
 *       400: { description: Booking is not Confirmed }
 *       404: { description: Booking not found }
 *       409: { description: Not the event day, or already checked in }
 */
router.post("/:bookingId/event-day/check-in", ownsBooking, checkIn);

/**
 * @swagger
 * /api/bookings/{bookingId}/event-day/setup:
 *   post:
 *     summary: Submit proof-of-setup photos (marks setup done)
 *     description: >
 *       Replaces setupPhotos and stamps setupCompletedAt. Photos are
 *       uploaded client-side first; only http(s) URLs are accepted.
 *     tags: [Bookings]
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
 *             required: [photos]
 *             properties:
 *               photos:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 10
 *                 items: { type: string, format: uri }
 *     responses:
 *       200: { description: Setup completed }
 *       400: { description: Validation failed, or booking is not Confirmed }
 *       404: { description: Booking not found }
 *       409: { description: Not checked in }
 */
router.post("/:bookingId/event-day/setup", ownsBooking, completeSetup);

/**
 * @swagger
 * /api/bookings/{bookingId}/event-day/payment-request:
 *   post:
 *     summary: Ask the customer for the balance
 *     description: >
 *       Stamps paymentRequestedAt (asking again refreshes it). Nothing is
 *       sent to the customer — no SMS/push system exists; the app shares the
 *       ask itself.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Payment requested }
 *       400: { description: Booking is not Confirmed }
 *       404: { description: Booking not found }
 *       409: { description: Not checked in, or already fully paid }
 */
router.post("/:bookingId/event-day/payment-request", ownsBooking, requestPayment);

/**
 * @swagger
 * /api/bookings/{bookingId}/event-day/payment-defer:
 *   post:
 *     summary: Collect the balance later
 *     description: Stamps paymentDeferredAt — the vendor chose "Collect later".
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Payment collection deferred }
 *       400: { description: Booking is not Confirmed }
 *       404: { description: Booking not found }
 *       409: { description: Not checked in }
 */
router.post("/:bookingId/event-day/payment-defer", ownsBooking, deferPayment);

/**
 * @swagger
 * /api/bookings/{bookingId}/event-day/teardown:
 *   post:
 *     summary: Mark the venue cleared
 *     description: >
 *       Stamps teardownCompletedAt. Needs setup done, and not before the
 *       event starts (the slot's start time, or the event day's IST midnight
 *       when no slot was booked).
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Teardown completed }
 *       400: { description: Booking is not Confirmed }
 *       404: { description: Booking not found }
 *       409: { description: Not checked in, setup not done, or the event hasn't started }
 */
router.post("/:bookingId/event-day/teardown", ownsBooking, completeTeardown);

/**
 * @swagger
 * /api/bookings/{bookingId}/event-day/ground-contact:
 *   put:
 *     summary: Assign or replace the on-ground contact
 *     description: >
 *       Sets groundStaff with a fresh unguessable code, so replacing the
 *       contact retires the previous link. The phone is stored as
 *       "+91XXXXXXXXXX". Nothing is sent to the contact — the app shares
 *       groundStaff.link itself.
 *     tags: [Bookings]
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
 *             required: [name, phone]
 *             properties:
 *               name: { type: string, minLength: 1, maxLength: 60 }
 *               phone:
 *                 type: string
 *                 description: 10-digit Indian mobile; "+91"/"0" prefixes, spaces and dashes are accepted.
 *                 example: "98765 43210"
 *     responses:
 *       200: { description: Ground contact assigned }
 *       400: { description: Validation failed, or booking is not Confirmed }
 *       404: { description: Booking not found }
 *   delete:
 *     summary: Remove the on-ground contact
 *     description: Clears groundStaff; the contact's link stops working.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Ground contact removed }
 *       400: { description: Booking is not Confirmed }
 *       404: { description: Booking not found }
 */
router.put("/:bookingId/event-day/ground-contact", ownsBooking, setGroundContact);
router.delete("/:bookingId/event-day/ground-contact", ownsBooking, removeGroundContact);

/**
 * @swagger
 * /api/bookings/{bookingId}/event-day/day-requests/{requestId}/update:
 *   post:
 *     summary: Answer one of the customer's day requests
 *     description: >
 *       Sets the request's update (replacing any earlier one) and moves it to
 *       Updated. Send a message, photos, or both.
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: requestId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               message: { type: string, maxLength: 1000 }
 *               photos:
 *                 type: array
 *                 maxItems: 10
 *                 items: { type: string, format: uri }
 *     responses:
 *       200: { description: Update sent }
 *       400: { description: Validation failed, or booking is not Confirmed }
 *       404: { description: Booking or day request not found }
 */
router.post("/:bookingId/event-day/day-requests/:requestId/update", ownsBooking, updateDayRequest);
router.post("/:bookingId/event-day/milestone", ownsBooking, recordMilestone);
router.post("/:bookingId/event-day/at-risk", ownsBooking, flagAtRisk);

/**
 * @swagger
 * components:
 *   schemas:
 *     ExtraCharge:
 *       type: object
 *       description: >
 *         Something the customer asked for at the venue that the package
 *         doesn't cover. Not payable until approved. Approving it adds
 *         `amount` to pricing.additionalCharges, `total` to totalAmount, and
 *         a Pending payment milestone of exactly `total` (its
 *         `extraChargeId` is this charge's _id, its title "Extra: <title>").
 *       properties:
 *         _id: { type: string }
 *         title: { type: string, example: "Extra balloon photo wall" }
 *         reason: { type: string, nullable: true, example: "You asked for a balloon wall near the stage for photos." }
 *         proofPhotos: { type: array, items: { type: string, format: uri } }
 *         amount: { type: number, description: "The vendor's price before GST", example: 2400 }
 *         taxRatePct: { type: number, example: 18 }
 *         taxIncluded: { type: boolean, description: "The package's GST is inclusive, so no GST is added" }
 *         tax: { type: number, example: 432 }
 *         total: { type: number, description: "What the customer approves and pays (amount + tax)", example: 2832 }
 *         status: { type: string, enum: [Pending, Approved, OnHold, Removed, Withdrawn] }
 *         raisedBy: { $ref: '#/components/schemas/ExtraChargeActor' }
 *         raisedAt: { type: string, format: date-time }
 *         decidedBy: { $ref: '#/components/schemas/ExtraChargeActor' }
 *         decidedAt: { type: string, format: date-time, nullable: true }
 *         decisionNote: { type: string, nullable: true }
 *         holdTicket: { type: string, nullable: true, description: "The customer's help ticket while OnHold" }
 *         heldAt: { type: string, format: date-time, nullable: true }
 *         milestoneId: { type: string, nullable: true, description: "The milestone collecting it, once Approved" }
 *         history:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               at: { type: string, format: date-time }
 *               action: { type: string, enum: [raised, approved, held, removed, withdrawn, paid, repriced] }
 *               by: { $ref: '#/components/schemas/ExtraChargeActor' }
 *               from: { type: string, nullable: true }
 *               to: { type: string, nullable: true }
 *               note: { type: string, nullable: true }
 *     ExtraChargeActor:
 *       type: object
 *       nullable: true
 *       properties:
 *         kind: { type: string, enum: [Vendor, Customer, Admin] }
 *         id: { type: string, nullable: true }
 *         name: { type: string, nullable: true }
 */

/**
 * @swagger
 * /api/bookings/{bookingId}/extra-charges:
 *   post:
 *     summary: Raise an event-day extra charge for the customer to approve
 *     description: >
 *       Requires the vendor's token (Authorization: Bearer), always — and the
 *       booking must be the vendor's. Confirmed bookings only, from the start
 *       of the event's IST day until 48 hours after the event ends. `amount`
 *       is BEFORE GST: the server adds GST at the booking's rate exactly as
 *       the pricing breakdown does (nothing is added when the package's GST
 *       is inclusive). The charge starts Pending and changes nothing about
 *       the booking's money until the customer approves it.
 *     tags: [Bookings]
 *     security: [{ bearerAuth: [] }]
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
 *             required: [title, amount]
 *             properties:
 *               title: { type: string, minLength: 2, maxLength: 80 }
 *               reason: { type: string, maxLength: 500 }
 *               amount: { type: number, minimum: 0.01, maximum: 500000, description: "Before GST, at most two decimals" }
 *               proofPhotos: { type: array, maxItems: 5, items: { type: string, format: uri, description: "https URL, uploaded first" } }
 *     responses:
 *       201:
 *         description: Raised. `charge` is the new charge; `booking` the updated booking.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status: { type: string, example: SUCCESS }
 *                 charge: { $ref: '#/components/schemas/ExtraCharge' }
 *                 booking: { type: object }
 *       400: { description: Validation failed, or the booking isn't Confirmed }
 *       401: { description: No or invalid vendor token }
 *       403: { description: Another vendor's booking }
 *       404: { description: Booking not found }
 *       409: { description: "Outside the window (code CHARGE_WINDOW), or the booking already has 20 charges" }
 */
router.post(
  "/:bookingId/extra-charges",
  requireVendor(ownerOfBooking, { alwaysEnforce: true }),
  validateRequest(raiseExtraChargeSchema),
  raiseVendorCharge
);

/**
 * @swagger
 * /api/bookings/{bookingId}/extra-charges/{chargeId}:
 *   delete:
 *     summary: Withdraw an extra charge the customer hasn't approved yet
 *     description: >
 *       Pending or OnHold charges only. An approved charge can only be
 *       removed by Eventory. Requires the vendor's token, always.
 *     tags: [Bookings]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: bookingId, required: true, schema: { type: string } }
 *       - { in: path, name: chargeId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note: { type: string, maxLength: 500 }
 *     responses:
 *       200: { description: Withdrawn }
 *       401: { description: No or invalid vendor token }
 *       403: { description: Another vendor's booking }
 *       404: { description: Booking or charge not found }
 *       409: { description: "Already approved/removed/withdrawn (code CHARGE_NOT_OPEN), or it changed meanwhile (CHARGE_CHANGED)" }
 */
router.delete(
  "/:bookingId/extra-charges/:chargeId",
  requireVendor(ownerOfBooking, { alwaysEnforce: true }),
  validateRequest(withdrawExtraChargeSchema),
  withdrawVendorCharge
);

export default router;
