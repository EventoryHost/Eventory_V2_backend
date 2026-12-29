import express from "express";
const router = express.Router();
import vendorRoutes from "./vendorRoutes.js";
import customerRoutes from "./customerRoutes.js";
import customerAuthRoutes from "./customerAuthRoutes.js";
import customerPhoneRoutes from "./customerPhoneRoutes.js";
import customerDiscoveryRoutes from "./customerDiscoveryRoutes.js";
import customerWishlistRoutes from "./customerWishlistRoutes.js";
import customerCompareRoutes from "./customerCompareRoutes.js";
import customerCartRoutes from "./customerCartRoutes.js";
import customerCheckoutRoutes from "./customerCheckoutRoutes.js";
import customerRecoveryRoutes from "./customerRecoveryRoutes.js";
import customerRetargetingRoutes from "./customerRetargetingRoutes.js";
import customerPaymentRoutes from "./customerPaymentRoutes.js";
import customerBookingRoutes from "./customerBookingRoutes.js";
import customerViewedRoutes from "./customerViewedRoutes.js";
import customerPaymentMethodRoutes from "./customerPaymentMethodRoutes.js";
import customerChatRoutes from "./customerChatRoutes.js";
import customerBecomeVendorRoutes from "./customerBecomeVendorRoutes.js";
import authRoutes from "./authRoutes.js";
import verificationRoutes from "./verificationRoutes.js";
import packageRoutes from "./packageRoutes.js";
import templateRoutes from "./templateRoutes.js";
import calendarRoutes from "./calendarRoutes.js";
import bookingRoutes from "./bookingRoutes.js";
import enquiryRoutes from "./enquiryRoutes.js";
import transactionRoutes from "./transactionRoutes.js";
import redirectRoutes from "./redirectRoutes.js";
import groundRoutes from "./groundRoutes.js";
import vendorNotificationRoutes from "./vendorNotificationRoutes.js";
import customerWhatsAppRoutes from "./customerWhatsAppRoutes.js";
import { handleInteraktWebhook } from "../controllers/interaktWebhookController.js";

// Admin Routes
import adminVendorRoutes from "./adminVendorRoutes.js";
import adminPackageRoutes from "./adminPackageRoutes.js";
import adminBookingRoutes from "./adminBookingRoutes.js";
import adminCartRoutes from "./adminCartRoutes.js";
import adminPayoutRoutes from "./adminPayoutRoutes.js";
import adminPaymentRoutes from "./adminPaymentRoutes.js";
import { requireAdmin } from "../middlewares/adminAuth.js";
import adminTemplateRoutes from "./adminTemplateRoutes.js";
import adminDashboardRoutes from "./adminDashboardRoutes.js";
import adminHelpRequestRoutes from "./adminHelpRequestRoutes.js";
import adminCommercialRoutes from "./adminCommercialRoutes.js";
import adminSupportChatRoutes from "./adminSupportChatRoutes.js";
import adminEmReplyTemplateRoutes from "./adminEmReplyTemplateRoutes.js";
import adminCouponRoutes from "./adminCouponRoutes.js";
import customerCouponRoutes from "./customerCouponRoutes.js";
import supportChatRoutes from "./supportChatRoutes.js";
import { slackEvents, slackInteractions } from "../controllers/slackController.js";

/**
 * API namespace convention:
 *  - Plain CRUD on an actor's own resource stays flat + plural, matching the
 *    existing vendor style: /api/vendors, /api/customers.
 *  - Anything that isn't simple CRUD, or that could otherwise collide in
 *    name/semantics with an equivalent vendor-facing route, is namespaced
 *    under /api/customer/<feature>: e.g. /api/customer/auth today, and
 *    future additions like /api/customer/cart, /api/customer/wishlist,
 *    /api/customer/bookings ("my bookings", distinct from the vendor's
 *    /api/bookings which lists a vendor's incoming bookings).
 *  - Vendor routes were built before this convention existed and stay as
 *    they are (flat, e.g. /api/auth for vendor auth) rather than being
 *    renamed — renaming a live vendor endpoint is a breaking change with no
 *    benefit to the customer-side build.
 */

/**
 * @swagger
 * /api/health:
 *   get:
 *     summary: API Health Check
 *     description: Returns the status of the API server.
 *     tags:
 *       - System
 *     responses:
 *       200:
 *         description: Server is running successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Server is running
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 */
// Health check
router.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Server is running",
    timestamp: new Date().toISOString(),
  });
});

// Mount feature routes below
router.use("/vendors", vendorRoutes);
router.use("/customers", customerRoutes);
router.use("/customer/auth", customerAuthRoutes);
router.use("/customer/phone", customerPhoneRoutes);
router.use("/customer", customerDiscoveryRoutes);
router.use("/customer/wishlist", customerWishlistRoutes);
router.use("/customer/compare", customerCompareRoutes);
router.use("/customer/cart", customerCartRoutes);
router.use("/customer/checkout", customerCheckoutRoutes);
router.use("/customer/recovery", customerRecoveryRoutes);
router.use("/customer/retargeting", customerRetargetingRoutes);
router.use("/customer/payments", customerPaymentRoutes);
router.use("/customer/viewed", customerViewedRoutes);
router.use("/customer/payment-methods", customerPaymentMethodRoutes);
router.use("/customer/bookings", customerBookingRoutes);
router.use("/customer/chat", customerChatRoutes);
router.use("/customer/become-vendor", customerBecomeVendorRoutes);
router.use("/customer/whatsapp-consent", customerWhatsAppRoutes);
router.use("/auth", authRoutes);
router.use("/verification", verificationRoutes);
router.use("/packages", packageRoutes);
router.use("/templates", templateRoutes);
router.use("/calendar", calendarRoutes);
router.use("/bookings", bookingRoutes);
router.use("/enquiries", enquiryRoutes);
router.use("/transactions", transactionRoutes);
router.use("/notifications", vendorNotificationRoutes);
router.use("/redirect", redirectRoutes);
// Public ground-contact view (no auth) — see groundRoutes.js.
router.use("/ground", groundRoutes);

// Mount Admin Routes — every one behind requireAdmin (ADMIN_AUTH_MODE).
router.use("/admin", requireAdmin);
router.use("/admin/vendors", adminVendorRoutes);
router.use("/admin/packages", adminPackageRoutes);
router.use("/admin/bookings", adminBookingRoutes);
router.use("/admin/carts", adminCartRoutes);
router.use("/admin/payouts", adminPayoutRoutes);
router.use("/admin/payments", adminPaymentRoutes);
router.use("/admin/templates", adminTemplateRoutes);
router.use("/admin/dashboard", adminDashboardRoutes);
router.use("/admin/help-requests", adminHelpRequestRoutes);
router.use("/admin/commercial", adminCommercialRoutes);
router.use("/admin/support-chats", adminSupportChatRoutes);
router.use("/admin/em-reply-templates", adminEmReplyTemplateRoutes);
router.use("/admin/coupons", adminCouponRoutes);
router.use("/customer/coupons", customerCouponRoutes);
router.use("/support/chats", supportChatRoutes);

// Slack's Interactivity Request URL ("Mark resolved" on help ticket posts):
// https://<backend host>/api/slack/interactions
router.post("/slack/interactions", slackInteractions);
// Slack's Event Subscriptions Request URL (message.channels / message.groups):
// replies in a ticket's thread reach the customer's help chat.
// https://<backend host>/api/slack/events
router.post("/slack/events", slackEvents);
// Interakt's message-status webhook (Developer Settings → Webhooks), signed
// with INTERAKT_WEBHOOK_SECRET: https://<backend host>/api/webhooks/interakt
router.post("/webhooks/interakt", handleInteraktWebhook);

export default router;


