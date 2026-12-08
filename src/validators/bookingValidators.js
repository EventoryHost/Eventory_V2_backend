import {
  PAYMENT_TYPES,
  MILESTONE_STATUSES,
  CHANGE_TYPES,
  ITEM_KINDS,
  CHANGE_REQUEST_STATUSES,
} from "../models/Booking.js";
import { ENQUIRY_PRIORITIES, MATCH_STRENGTHS } from "../models/Enquiry.js";

const PRICING_AMOUNT_FIELDS = [
  "itemsAdded",
  "substituteItemsAdded",
  "addonsAdded",
  "itemsRemoved",
  "addonsRemoved",
  "additionalCharges",
  "discountAmount",
];

// ─── Shared field validators ────────────────────────────────
// Bookings and enquiries negotiate over the same shapes, so the rules for the
// vendor's decisions, pricing rows and instalment plan are written once.

const VENDOR_NOTE_MAX = 500;

// The vendor's optional note on a decision (their reason when rejecting).
const checkVendorNote = (decision, field, errors) => {
  if (
    decision?.vendorNote !== undefined &&
    decision.vendorNote !== null &&
    (typeof decision.vendorNote !== "string" || decision.vendorNote.length > VENDOR_NOTE_MAX)
  ) {
    errors.push(`${field}.vendorNote must be a string of at most ${VENDOR_NOTE_MAX} characters`);
  }
};

const checkChangeRequestDecisions = (changeRequests, errors) => {
  if (!Array.isArray(changeRequests)) {
    errors.push("changeRequests must be an array");
    return;
  }
  changeRequests.forEach((decision, i) => {
    if (!decision?.id) {
      errors.push(`changeRequests[${i}].id is required`);
    }
    if (
      decision?.status !== undefined &&
      !CHANGE_REQUEST_STATUSES.includes(decision.status)
    ) {
      errors.push(
        `changeRequests[${i}].status must be one of: ${CHANGE_REQUEST_STATUSES.join(", ")}`
      );
    }
    if (
      decision?.qty !== undefined &&
      (typeof decision.qty !== "number" || decision.qty < 1)
    ) {
      errors.push(`changeRequests[${i}].qty must be a number >= 1`);
    }
    checkVendorNote(decision, `changeRequests[${i}]`, errors);
  });
};

// Customization requests carry only a decision here — the request itself was
// authored customer-side (PDP "Customize items") and is never edited by the
// vendor, so unlike checkChangeRequestDecisions there is no qty to validate.
const checkCustomizeRequestDecisions = (customizeRequests, errors) => {
  if (!Array.isArray(customizeRequests)) {
    errors.push("customizeRequests must be an array");
    return;
  }
  customizeRequests.forEach((decision, i) => {
    if (!decision?.id) {
      errors.push(`customizeRequests[${i}].id is required`);
    }
    if (
      decision?.status !== undefined &&
      !CHANGE_REQUEST_STATUSES.includes(decision.status)
    ) {
      errors.push(
        `customizeRequests[${i}].status must be one of: ${CHANGE_REQUEST_STATUSES.join(", ")}`
      );
    }
    checkVendorNote(decision, `customizeRequests[${i}]`, errors);
  });
};

const checkPricing = (pricing, errors) => {
  if (typeof pricing !== "object" || pricing === null) {
    errors.push("pricing must be an object");
    return;
  }
  if (
    pricing.basePrice !== undefined &&
    pricing.basePrice !== null &&
    (typeof pricing.basePrice !== "number" || pricing.basePrice < 0)
  ) {
    errors.push("pricing.basePrice must be a number >= 0");
  }
  for (const field of PRICING_AMOUNT_FIELDS) {
    if (
      pricing[field] !== undefined &&
      (typeof pricing[field] !== "number" || pricing[field] < 0)
    ) {
      errors.push(`pricing.${field} must be a number >= 0`);
    }
  }
  if (
    pricing.taxRatePct !== undefined &&
    (typeof pricing.taxRatePct !== "number" ||
      pricing.taxRatePct < 0 ||
      pricing.taxRatePct > 100)
  ) {
    errors.push("pricing.taxRatePct must be a number between 0 and 100");
  }
  if (
    pricing.additionalChargesLabel !== undefined &&
    pricing.additionalChargesLabel !== null &&
    (typeof pricing.additionalChargesLabel !== "string" ||
      pricing.additionalChargesLabel.length > 100)
  ) {
    errors.push("pricing.additionalChargesLabel must be a string of at most 100 characters");
  }
};

const checkPaymentMilestones = (paymentMilestones, errors) => {
  if (!Array.isArray(paymentMilestones)) {
    errors.push("paymentMilestones must be an array");
    return;
  }
  const seen = new Set();
  paymentMilestones.forEach((milestone, i) => {
    const title = milestone?.title?.trim();
    if (!title) {
      errors.push(`paymentMilestones[${i}].title is required`);
    } else if (seen.has(title.toLowerCase())) {
      errors.push(`paymentMilestones[${i}].title "${title}" is duplicated`);
    } else {
      seen.add(title.toLowerCase());
    }

    if (typeof milestone?.amount !== "number" || milestone.amount < 0) {
      errors.push(`paymentMilestones[${i}].amount must be a number >= 0`);
    }

    if (
      milestone?.percentage !== undefined &&
      milestone.percentage !== null &&
      (typeof milestone.percentage !== "number" ||
        milestone.percentage < 0 ||
        milestone.percentage > 100)
    ) {
      errors.push(
        `paymentMilestones[${i}].percentage must be a number between 0 and 100`
      );
    }

    if (
      milestone?.status !== undefined &&
      !MILESTONE_STATUSES.includes(milestone.status)
    ) {
      errors.push(
        `paymentMilestones[${i}].status must be one of: ${MILESTONE_STATUSES.join(", ")}`
      );
    }
  });
};

const checkAttachments = (attachments, field, errors) => {
  if (!Array.isArray(attachments)) {
    errors.push(`${field} must be an array`);
    return;
  }
  attachments.forEach((attachment, i) => {
    // A bare URL string is accepted and normalised by the controller.
    if (typeof attachment === "string") return;
    if (!attachment || typeof attachment !== "object") {
      errors.push(`${field}[${i}] must be a string or an object`);
      return;
    }
    if (typeof attachment.name !== "string" || !attachment.name.trim()) {
      errors.push(`${field}[${i}].name is required`);
    }
    if (
      attachment.sizeBytes !== undefined &&
      attachment.sizeBytes !== null &&
      (typeof attachment.sizeBytes !== "number" || attachment.sizeBytes < 0)
    ) {
      errors.push(`${field}[${i}].sizeBytes must be a number >= 0`);
    }
  });
};

// ─── Bookings ───────────────────────────────────────────────

/**
 * Validate booking creation payload.
 */
export const validateCreateBooking = (body) => {
  const errors = [];

  if (!body.customer || !body.customer.name || !body.customer.name.trim()) {
    errors.push("customer.name is required");
  }

  if (!body.packageId) {
    errors.push("packageId is required");
  }

  if (!body.eventDate) {
    errors.push("eventDate is required");
  } else if (isNaN(new Date(body.eventDate).getTime())) {
    errors.push("eventDate is not a valid date");
  }

  if (!body.startTime) errors.push("startTime is required");
  if (!body.endTime) errors.push("endTime is required");

  if (!body.paymentType) {
    errors.push("paymentType is required");
  } else if (!PAYMENT_TYPES.includes(body.paymentType)) {
    errors.push(`paymentType must be one of: ${PAYMENT_TYPES.join(", ")}`);
  }

  if (body.guestRange) {
    const { min, max } = body.guestRange;
    if (min !== undefined && max !== undefined && Number(min) > Number(max)) {
      errors.push("guestRange.min must be less than or equal to guestRange.max");
    }
  }

  return { valid: errors.length === 0, errors };
};

export const validateChangeRequests = (body) => {
  const errors = [];
  const changes = body.changes;

  if (!Array.isArray(changes) || changes.length === 0) {
    return { valid: false, errors: ["changes must be a non-empty array"] };
  }

  changes.forEach((change, i) => {
    if (!change || typeof change !== "object") {
      errors.push(`changes[${i}] must be an object`);
      return;
    }

    if (!CHANGE_TYPES.includes(change.changeType)) {
      errors.push(`changes[${i}].changeType must be one of: ${CHANGE_TYPES.join(", ")}`);
    }

    if (typeof change.category !== "string" || !change.category.trim()) {
      errors.push(`changes[${i}].category is required`);
    }

    if (typeof change.item !== "string" || !change.item.trim()) {
      errors.push(`changes[${i}].item is required`);
    }

    if (change.itemKind !== undefined && !ITEM_KINDS.includes(change.itemKind)) {
      errors.push(`changes[${i}].itemKind must be one of: ${ITEM_KINDS.join(", ")}`);
    }

    if (
      change.qty !== undefined &&
      (typeof change.qty !== "number" || change.qty < 1)
    ) {
      errors.push(`changes[${i}].qty must be a number >= 1`);
    }
  });

  return { valid: errors.length === 0, errors };
};

const MAX_CUSTOM_ADD_ONS = 50;

const checkCustomAddOns = (customAddOns, errors) => {
  if (!Array.isArray(customAddOns)) {
    errors.push("customAddOns must be an array");
    return;
  }
  if (customAddOns.length > MAX_CUSTOM_ADD_ONS) {
    errors.push(`customAddOns can hold at most ${MAX_CUSTOM_ADD_ONS} add-ons`);
  }
  customAddOns.forEach((addOn, i) => {
    if (!addOn || typeof addOn !== "object" || Array.isArray(addOn)) {
      errors.push(`customAddOns[${i}] must be an object`);
      return;
    }
    if (typeof addOn.name !== "string" || !addOn.name.trim()) {
      errors.push(`customAddOns[${i}].name is required`);
    }
    if (
      addOn.price !== undefined &&
      addOn.price !== null &&
      (typeof addOn.price !== "number" || !Number.isFinite(addOn.price) || addOn.price < 0)
    ) {
      errors.push(`customAddOns[${i}].price must be a number >= 0`);
    }
    if (
      addOn.quantity !== undefined &&
      addOn.quantity !== null &&
      (typeof addOn.quantity !== "number" || !Number.isInteger(addOn.quantity) || addOn.quantity < 1)
    ) {
      errors.push(`customAddOns[${i}].quantity must be an integer >= 1`);
    }
    if (
      addOn.details !== undefined &&
      addOn.details !== null &&
      (typeof addOn.details !== "object" || Array.isArray(addOn.details))
    ) {
      errors.push(`customAddOns[${i}].details must be an object`);
    }
    for (const field of ["id", "addOnType", "category", "subCategory", "billingUnit", "image"]) {
      if (addOn[field] !== undefined && addOn[field] !== null && typeof addOn[field] !== "string") {
        errors.push(`customAddOns[${i}].${field} must be a string`);
      }
    }
  });
};

export const validateBookingUpdate = (body) => {
  const errors = [];
  const {
    changeRequests,
    customizeRequests,
    pricing,
    paymentMilestones,
    calendarNote,
    confirm,
    customAddOns,
  } = body;

  if (
    changeRequests === undefined &&
    customizeRequests === undefined &&
    pricing === undefined &&
    paymentMilestones === undefined &&
    calendarNote === undefined &&
    confirm === undefined &&
    customAddOns === undefined
  ) {
    return {
      valid: false,
      errors: [
        "nothing to update — send changeRequests, customizeRequests, pricing, paymentMilestones, calendarNote, customAddOns or confirm",
      ],
    };
  }

  if (customAddOns !== undefined) checkCustomAddOns(customAddOns, errors);

  if (confirm !== undefined && typeof confirm !== "boolean") {
    errors.push("confirm must be a boolean");
  }

  if (changeRequests !== undefined) {
    checkChangeRequestDecisions(changeRequests, errors);
  }
  if (customizeRequests !== undefined) {
    checkCustomizeRequestDecisions(customizeRequests, errors);
  }
  if (pricing !== undefined) checkPricing(pricing, errors);
  if (paymentMilestones !== undefined) {
    checkPaymentMilestones(paymentMilestones, errors);
  }

  return { valid: errors.length === 0, errors };
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The vendor re-plans the instalments still owed. Every milestone needs a real
 * due date: this is the screen that fixes a schedule whose dates have lapsed,
 * so a date already in the past (beyond a day of timezone slack) is refused.
 */
export const validatePaymentMilestonesUpdate = (body) => {
  const errors = [];
  const milestones = body?.milestones;

  if (!Array.isArray(milestones) || milestones.length === 0) {
    return { valid: false, errors: ["milestones must be a non-empty array"] };
  }

  const seen = new Set();
  const earliest = Date.now() - MS_PER_DAY;
  milestones.forEach((milestone, i) => {
    const title = milestone?.title?.trim();
    if (!title) {
      errors.push(`milestones[${i}].title is required`);
    } else if (seen.has(title.toLowerCase())) {
      errors.push(`milestones[${i}].title "${title}" is duplicated`);
    } else {
      seen.add(title.toLowerCase());
    }

    if (
      typeof milestone?.percentage !== "number" ||
      milestone.percentage < 0 ||
      milestone.percentage > 100
    ) {
      errors.push(`milestones[${i}].percentage must be a number between 0 and 100`);
    }

    const due = milestone?.dueDate ? new Date(milestone.dueDate) : null;
    if (!due || Number.isNaN(due.getTime())) {
      errors.push(`milestones[${i}].dueDate must be a valid date`);
    } else if (milestone.status !== "Received" && due.getTime() < earliest) {
      errors.push(`milestones[${i}].dueDate cannot be in the past`);
    }
  });

  return { valid: errors.length === 0, errors };
};

// ─── Enquiries ──────────────────────────────────────────────

/**
 * Validate enquiry creation payload.
 */
export const validateCreateEnquiry = (body) => {
  const errors = [];

  if (!body.customer || !body.customer.name || !body.customer.name.trim()) {
    errors.push("customer.name is required");
  }

  if (!body.eventDate) {
    errors.push("eventDate is required");
  } else if (isNaN(new Date(body.eventDate).getTime())) {
    errors.push("eventDate is not a valid date");
  }

  if (
    body.budgetMin !== undefined &&
    body.budgetMax !== undefined &&
    body.budgetMin > body.budgetMax
  ) {
    errors.push("budgetMin must be less than or equal to budgetMax");
  }

  if (
    body.guestCountMin !== undefined &&
    body.guestCountMax !== undefined &&
    Number(body.guestCountMin) > Number(body.guestCountMax)
  ) {
    errors.push("guestCountMin must be less than or equal to guestCountMax");
  }

  if (body.matchStrength != null && !MATCH_STRENGTHS.includes(body.matchStrength)) {
    errors.push(`matchStrength must be one of: ${MATCH_STRENGTHS.join(", ")}`);
  }

  if (body.priority != null && !ENQUIRY_PRIORITIES.includes(body.priority)) {
    errors.push(`priority must be one of: ${ENQUIRY_PRIORITIES.join(", ")}`);
  }

  if (body.attachments !== undefined) {
    checkAttachments(body.attachments, "attachments", errors);
  }

  // An empty array is a customer who requested no changes, not a mistake.
  const hasChanges = Array.isArray(body.changes)
    ? body.changes.length > 0
    : body.changes !== undefined;
  if (hasChanges) {
    errors.push(...validateChangeRequests(body).errors);
  }

  if (body.customizeRequests !== undefined) {
    checkNewCustomizeRequests(body.customizeRequests, errors);
  }

  if (body.priceEnquiry !== undefined) {
    const { answers } = body.priceEnquiry ?? {};
    if (answers !== undefined) {
      if (!Array.isArray(answers)) {
        errors.push("priceEnquiry.answers must be an array");
      } else {
        answers.forEach((answer, i) => {
          if (typeof answer?.question !== "string" || !answer.question.trim()) {
            errors.push(`priceEnquiry.answers[${i}].question is required`);
          }
        });
      }
    }
  }

  if (body.pricing !== undefined) checkPricing(body.pricing, errors);

  return { valid: errors.length === 0, errors };
};

/**
 * Validate the vendor's edits to an enquiry — the decisions on the customer's
 * requests, the pricing, payment plan and custom add-ons they were agreed at,
 * and whether this save sends the proposal.
 */
export const validateEnquiryUpdate = (body) => {
  const errors = [];
  const {
    changeRequests,
    customizeRequests,
    pricing,
    paymentMilestones,
    customAddOns,
    notes,
    send,
  } = body;

  if (
    changeRequests === undefined &&
    customizeRequests === undefined &&
    pricing === undefined &&
    paymentMilestones === undefined &&
    customAddOns === undefined &&
    notes === undefined &&
    send === undefined
  ) {
    return {
      valid: false,
      errors: [
        "nothing to update — send changeRequests, customizeRequests, pricing, paymentMilestones, customAddOns, notes or send",
      ],
    };
  }

  if (send !== undefined && typeof send !== "boolean") {
    errors.push("send must be a boolean");
  }
  if (changeRequests !== undefined) {
    checkChangeRequestDecisions(changeRequests, errors);
  }
  if (customizeRequests !== undefined) {
    checkCustomizeRequestDecisions(customizeRequests, errors);
  }
  if (pricing !== undefined) checkPricing(pricing, errors);
  if (paymentMilestones !== undefined) {
    checkPaymentMilestones(paymentMilestones, errors);
  }
  if (customAddOns !== undefined) checkCustomAddOns(customAddOns, errors);

  return { valid: errors.length === 0, errors };
};

const CUSTOMIZE_REQUEST_TYPES = ["change", "add", "remove"];
const MAX_CUSTOMER_REQUESTS = 50;

const checkNewCustomizeRequests = (requests, errors) => {
  if (!Array.isArray(requests)) {
    errors.push("customizeRequests must be an array");
    return;
  }
  if (requests.length > MAX_CUSTOMER_REQUESTS) {
    errors.push(`customizeRequests can hold at most ${MAX_CUSTOMER_REQUESTS} requests`);
  }
  requests.forEach((request, i) => {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      errors.push(`customizeRequests[${i}] must be an object`);
      return;
    }
    for (const field of ["setupId", "itemId", "label"]) {
      if (typeof request[field] !== "string" || !request[field].trim()) {
        errors.push(`customizeRequests[${i}].${field} is required`);
      }
    }
    if (!CUSTOMIZE_REQUEST_TYPES.includes(request.requestType)) {
      errors.push(
        `customizeRequests[${i}].requestType must be one of: ${CUSTOMIZE_REQUEST_TYPES.join(", ")}`
      );
    }
    if (
      request.quantity !== undefined &&
      request.quantity !== null &&
      (!Number.isInteger(request.quantity) || request.quantity < 0)
    ) {
      errors.push(`customizeRequests[${i}].quantity must be an integer >= 0`);
    }
    for (const field of ["type", "volume"]) {
      if (request[field] !== undefined && request[field] !== null && typeof request[field] !== "string") {
        errors.push(`customizeRequests[${i}].${field} must be a string`);
      }
    }
    if (
      request.colours !== undefined &&
      (!Array.isArray(request.colours) || request.colours.some((c) => typeof c !== "string"))
    ) {
      errors.push(`customizeRequests[${i}].colours must be an array of strings`);
    }
  });
};

/**
 * Validate the customer's follow-up requests on an enquiry: package
 * additions/removals (`changes`), per-item customizations
 * (`customizeRequests`), or both.
 */
export const validateEnquiryRequests = (body) => {
  const errors = [];
  const hasChanges = Array.isArray(body?.changes) && body.changes.length > 0;
  const hasCustomize =
    Array.isArray(body?.customizeRequests) && body.customizeRequests.length > 0;

  if (!hasChanges && !hasCustomize) {
    return {
      valid: false,
      errors: ["send at least one of changes or customizeRequests"],
    };
  }
  if (body.changes !== undefined && body.changes.length > 0) {
    errors.push(...validateChangeRequests(body).errors);
  }
  if (body.customizeRequests !== undefined) {
    checkNewCustomizeRequests(body.customizeRequests, errors);
  }
  return { valid: errors.length === 0, errors };
};

export const ENQUIRY_CUSTOMER_RESPONSES = ["Accepted", "Declined"];

/** Validate the customer's answer to the vendor's latest proposal. */
export const validateEnquiryProposalResponse = (body) => {
  const errors = [];
  if (!ENQUIRY_CUSTOMER_RESPONSES.includes(body?.status)) {
    errors.push(`status must be one of: ${ENQUIRY_CUSTOMER_RESPONSES.join(", ")}`);
  }
  if (
    body?.reason !== undefined &&
    body.reason !== null &&
    (typeof body.reason !== "string" || body.reason.length > 500)
  ) {
    errors.push("reason must be a string of at most 500 characters");
  }
  if (
    body?.proposalVersion !== undefined &&
    body.proposalVersion !== null &&
    !Number.isInteger(body.proposalVersion)
  ) {
    errors.push("proposalVersion must be an integer");
  }
  return { valid: errors.length === 0, errors };
};

/**
 * Validate a proposal submission. Everything is optional except the shape:
 * a vendor can send a proposal that only re-prices the package, or one that
 * only adds custom add-ons.
 */
export const validateSendProposal = (body) => {
  const errors = [];
  const {
    customPrice,
    pricing,
    paymentMilestones,
    lineItems,
    customAddons,
    attachments,
    mediaUrls,
  } = body;

  if (
    customPrice !== undefined &&
    customPrice !== null &&
    (typeof customPrice !== "number" || customPrice < 0)
  ) {
    errors.push("customPrice must be a number >= 0");
  }

  if (pricing !== undefined) checkPricing(pricing, errors);

  if (paymentMilestones !== undefined) {
    checkPaymentMilestones(paymentMilestones, errors);
  }

  if (lineItems !== undefined && !Array.isArray(lineItems)) {
    errors.push("lineItems must be an array");
  }

  if (mediaUrls !== undefined && !Array.isArray(mediaUrls)) {
    errors.push("mediaUrls must be an array");
  }

  if (attachments !== undefined) {
    checkAttachments(attachments, "attachments", errors);
  }

  if (customAddons !== undefined) {
    if (!Array.isArray(customAddons)) {
      errors.push("customAddons must be an array");
    } else {
      customAddons.forEach((addon, i) => {
        if (typeof addon?.name !== "string" || !addon.name.trim()) {
          errors.push(`customAddons[${i}].name is required`);
        }
        if (
          addon?.qty !== undefined &&
          (typeof addon.qty !== "number" || addon.qty < 1)
        ) {
          errors.push(`customAddons[${i}].qty must be a number >= 1`);
        }
        if (
          addon?.price !== undefined &&
          (typeof addon.price !== "number" || addon.price < 0)
        ) {
          errors.push(`customAddons[${i}].price must be a number >= 0`);
        }
      });
    }
  }

  return { valid: errors.length === 0, errors };
};
