/**
 * The customer WhatsApp notification catalogue — one entry per Interakt
 * template. `variables` is the ORDER of the template's body placeholders:
 * variables[0] fills {{1}}, variables[1] fills {{2}}, and so on. The
 * approved template must use exactly this many placeholders in this order
 * (docs/whatsapp/TEMPLATES.md has the copy for each).
 *
 * services/customerWhatsAppEvents.js builds a `vars` object per business
 * event; services/customerWhatsAppService.js turns it into bodyValues by
 * this order, so a template's variables are only ever defined here.
 *
 * `urlButton` — the var that fills the template's dynamic URL button
 * (button 0), e.g. "Pay now" → https://eventory.in/bookings/{{1}}. That
 * {{1}} is the button's own placeholder, numbered separately from the body's
 * `variables` (so it is never the body's {{1}}). The button's base URL lives
 * in the approved template; only the suffix is sent.
 * Sent only while WHATSAPP_PAYMENT_LINK_BUTTON is on — the approved template
 * must have the button by then, or Interakt rejects every send.
 *
 * `ttlHours` — how long a message stays worth sending. A send that is still
 * failing past this is dropped rather than delivered late (the caller can
 * pass an exact `expiresAt` instead, e.g. "before the event starts").
 */
export const CUSTOMER_WHATSAPP_TYPES = {
  welcome: {
    title: "Welcome message",
    category: "UTILITY",
    variables: ["customerName"],
    ttlHours: 24 * 7,
  },
  vendorResponse: {
    title: "New vendor response",
    category: "UTILITY",
    variables: ["customerName", "vendorName", "eventName", "eventDate", "enquiryId"],
    ttlHours: 48,
  },
  bookingRequest: {
    title: "Booking request submitted",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "vendorName", "eventName", "eventDate"],
    ttlHours: 24,
  },
  // Booking status update: one template per outcome (Meta rejected a single
  // template carrying the outcome as a variable).
  bookingAccepted: {
    title: "Booking status update — accepted",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "vendorName", "eventDate"],
    ttlHours: 48,
  },
  bookingDeclined: {
    title: "Booking status update — declined",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "vendorName", "eventDate"],
    ttlHours: 48,
  },
  bookingModification: {
    title: "Booking modification request",
    category: "UTILITY",
    variables: ["customerName", "vendorName", "bookingId", "eventDate"],
    ttlHours: 48,
  },
  bookingModified: {
    title: "Booking modification confirmed",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "vendorName", "eventDate"],
    ttlHours: 48,
  },
  // Booking cancelled: one template per side that cancelled.
  bookingCancelledByCustomer: {
    title: "Booking cancelled — by the customer",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "vendorName", "eventDate"],
    ttlHours: 48,
  },
  bookingCancelledByVendor: {
    title: "Booking cancelled — by the vendor",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "vendorName", "eventDate"],
    ttlHours: 48,
  },
  paymentSuccess: {
    title: "Payment successful",
    category: "UTILITY",
    variables: ["customerName", "amount", "bookingRef", "transactionRef"],
    ttlHours: 24,
  },
  paymentFailed: {
    title: "Payment failed",
    category: "UTILITY",
    variables: ["customerName", "amount", "bookingRef"],
    ttlHours: 6,
  },
  paymentReminder: {
    title: "Payment reminder",
    category: "UTILITY",
    variables: ["customerName", "amount", "milestoneTitle", "bookingId", "dueDate"],
    urlButton: "payBookingId",
    ttlHours: 24,
  },
  paymentOverdue: {
    title: "Payment due / overdue",
    category: "UTILITY",
    variables: ["customerName", "amount", "milestoneTitle", "bookingId", "dueDate"],
    urlButton: "payBookingId",
    ttlHours: 24,
  },
  paymentSchedule: {
    title: "Payment schedule ready",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "packageName", "totalAmount", "nextAmount", "nextDueDate"],
    ttlHours: 48,
  },
  customisationReceived: {
    title: "Customisation request received",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "packageName", "customisationDetails"],
    ttlHours: 24,
  },
  customisationRejected: {
    title: "Customisation request rejected",
    category: "UTILITY",
    variables: ["customerName", "vendorName", "rejectedItems", "bookingId", "reason"],
    ttlHours: 48,
  },
  proposalApproved: {
    title: "Proposal approved by customer",
    category: "UTILITY",
    variables: ["customerName", "bookingId", "vendorName"],
    ttlHours: 24,
  },
  refundInitiated: {
    title: "Refund initiated",
    category: "UTILITY",
    variables: ["customerName", "amount", "bookingId"],
    ttlHours: 72,
  },
  refundCompleted: {
    title: "Refund completed",
    category: "UTILITY",
    variables: ["customerName", "amount", "bookingId"],
    ttlHours: 72,
  },
  eventReminder: {
    title: "Upcoming event reminder",
    category: "UTILITY",
    variables: ["customerName", "eventName", "eventDate", "eventTime", "vendorName", "bookingId"],
    ttlHours: 24,
  },
  eventDay: {
    title: "Event-day reminder",
    category: "UTILITY",
    variables: ["customerName", "eventName", "eventTime", "vendorName", "bookingId"],
    ttlHours: 12,
  },
};

export const CUSTOMER_WHATSAPP_TYPE_KEYS = Object.keys(CUSTOMER_WHATSAPP_TYPES);

export default CUSTOMER_WHATSAPP_TYPES;
