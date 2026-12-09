import mongoose from "mongoose";
import Enquiry, {
  PRE_PROPOSAL_STATUSES,
  TERMINAL_ENQUIRY_STATUSES,
} from "../models/Enquiry.js";
import Booking, { PAYMENT_TYPES } from "../models/Booking.js";
import Package from "../models/Package.js";
import Vendor from "../models/Vendor.js";
import CalendarBlock from "../models/CalendarBlock.js";
import { generateISTId } from "../utils/idGenerator.js";
import {
  contextFromDeal,
  notifyVendor,
  resolveVendorActions,
} from "../services/vendorNotificationService.js";
import { applyCustomAddOns } from "../utils/customAddOns.js";
import { buildPackageSnapshot, packageGroupIdOf } from "../utils/packageSnapshot.js";
import { isSameVendor } from "../services/packageVariantService.js";
import customerWhatsApp from "../services/customerWhatsAppEvents.js";
import {
  applyPricingBreakdown,
  withPricingBreakdown,
} from "../utils/pricingBreakdown.js";
import {
  validateCreateEnquiry,
  validateEnquiryProposalResponse,
  validateEnquiryRequests,
  validateEnquiryUpdate,
  validateSendProposal,
} from "../validators/bookingValidators.js";

// ─── Constants ──────────────────────────────────────────────

/** Default vendor response window when the caller does not supply one. */
const RESPONSE_WINDOW_MS = 24 * 60 * 60 * 1000;

// ─── Helpers ────────────────────────────────────────────────

/**
 * Look an enquiry up by either its human-readable enquiryId (ENQ...) or its
 * MongoDB _id.
 */
const findEnquiry = async (enquiryId) =>
  enquiryId.startsWith("ENQ")
    ? Enquiry.findOne({ enquiryId })
    : Enquiry.findById(enquiryId);

const notFound = (res, message) =>
  res.status(404).json({ status: "FAILED", message });

const invalid = (res, errors) =>
  res
    .status(400)
    .json({ status: "FAILED", message: "Validation failed", errors });

const failed = (res, message, error) => {
  console.error(`${message}:`, error);
  return res.status(500).json({ status: "ERROR", message, error: error.message });
};

const terminal = (res, enquiry, verb) =>
  res.status(400).json({
    status: "FAILED",
    message: `Cannot ${verb} an enquiry with status "${enquiry.status}".`,
  });

/**
 * Check if a date has conflicts for the vendor (live bookings or calendar
 * blocks). Returns true if conflicting.
 */
const detectConflict = async (vendorId, eventDate) => {
  if (!eventDate) return false;

  const dateStart = new Date(eventDate);
  dateStart.setUTCHours(0, 0, 0, 0);
  const dateEnd = new Date(eventDate);
  dateEnd.setUTCHours(23, 59, 59, 999);

  const [otherBooking, calendarBlock] = await Promise.all([
    Booking.findOne({
      vendorId,
      eventDate: { $gte: dateStart, $lte: dateEnd },
      status: { $in: ["NewBooking", "Viewed", "InDiscussion", "Confirmed"] },
    }),
    CalendarBlock.findOne({
      vendorId,
      isActive: true,
      startDate: { $lte: dateEnd },
      endDate: { $gte: dateStart },
    }),
  ]);

  return !!(otherBooking || calendarBlock);
};

/**
 * Attachments may arrive as bare URLs from older clients. Normalise both forms
 * to the stored shape so the list can be rendered without fetching each file.
 */
const normaliseAttachments = (attachments) => {
  if (!Array.isArray(attachments)) return [];
  return attachments.map((attachment) => {
    if (typeof attachment === "string") {
      return {
        name: attachment.split("/").pop() || attachment,
        url: attachment,
      };
    }
    return {
      name: attachment.name.trim(),
      url: attachment.url ?? null,
      contentType: attachment.contentType ?? null,
      sizeBytes: attachment.sizeBytes ?? null,
    };
  });
};

/** Freeze a package onto the enquiry the same way a booking freezes it. */
const snapshotPackage = buildPackageSnapshot;

/**
 * Shape an enquiry for the wire: the derived pricing breakdown, plus the
 * `primaryPackage` the package snapshot replaced, so clients reading the older
 * field keep working.
 */
const withEnquiryDetails = (enquiry) => {
  const plain = withPricingBreakdown(enquiry);
  if (!plain) return plain;
  const snapshot = plain.packageSnapshot;
  return {
    ...plain,
    primaryPackage: snapshot
      ? { name: snapshot.name, price: snapshot.price, image: snapshot.image }
      : null,
  };
};

/**
 * A customer-side change opens the discussion, as on a booking. After a
 * proposal it is a revision: the vendor owes a revised quote, so the response
 * window starts again.
 */
const markInDiscussion = (enquiry) => {
  if (enquiry.status === "ProposalSent") {
    enquiry.proposalResponse = { status: "ChangesRequested", respondedAt: new Date() };
    enquiry.respondByAt = new Date(Date.now() + RESPONSE_WINDOW_MS);
    enquiry.status = "InDiscussion";
  } else if (PRE_PROPOSAL_STATUSES.includes(enquiry.status)) {
    enquiry.status = "InDiscussion";
  }
};

const newCustomizeRequests = (requests, requestedAt) =>
  (requests || []).map((request) => ({
    setupId: request.setupId.trim(),
    itemId: request.itemId.trim(),
    requestType: request.requestType,
    label: request.label.trim(),
    quantity: request.quantity ?? null,
    type: request.type?.trim() || null,
    colours: request.colours || [],
    volume: request.volume?.trim() || null,
    status: "Pending",
    requestedAt,
  }));

const pendingRequests = (enquiry) =>
  [...(enquiry.changeRequests || []), ...(enquiry.customizeRequests || [])].filter(
    (request) => request.status === "Pending"
  );

// ─── Controllers ────────────────────────────────────────────

/**
 * @desc    Create a new enquiry
 * @route   POST /api/enquiries/vendor/:vendorId
 */
export const createEnquiry = async (req, res) => {
  try {
    const { vendorId } = req.params;

    const validation = validateCreateEnquiry(req.body);
    if (!validation.valid) return invalid(res, validation.errors);

    if (!(await Vendor.exists({ id: vendorId }))) {
      return notFound(res, "Vendor not found");
    }

    let pkg = null;
    if (req.body.packageId) {
      pkg = await Package.findById(req.body.packageId);
      if (!pkg) return notFound(res, "Package not found");
      if (!(await isSameVendor(pkg.vendorId, vendorId))) {
        return res.status(400).json({ status: "FAILED", message: "That package belongs to a different vendor" });
      }
    }

    const enquiry = new Enquiry({
      enquiryId: generateISTId("ENQ"),
      vendorId,
      vendorType: req.body.vendorType || pkg?.vendorType || null,
      customer: {
        name: req.body.customer.name.trim(),
        phone: req.body.customer.phone || null,
        email: req.body.customer.email || null,
      },
      eventType: req.body.eventType || null,
      eventDate: req.body.eventDate ? new Date(req.body.eventDate) : null,
      startTime: req.body.startTime || null,
      endTime: req.body.endTime || null,
      location: req.body.location || null,
      mapLink: req.body.mapLink || null,
      budgetMin: req.body.budgetMin ?? null,
      budgetMax: req.body.budgetMax ?? null,
      requests: req.body.requests || [],
      matchStrength: req.body.matchStrength || null,
      notes: req.body.notes || null,
      receivedAt: new Date(),
      respondByAt: req.body.respondByAt
        ? new Date(req.body.respondByAt)
        : new Date(Date.now() + RESPONSE_WINDOW_MS),
      venueName: req.body.venueName || null,
      guestCountMin: req.body.guestCountMin ?? null,
      guestCountMax: req.body.guestCountMax ?? null,
      mealType: req.body.mealType || null,
      specialInstructions: req.body.specialInstructions || [],
      customerMessage: req.body.customerMessage || null,
      packageId: pkg?._id ?? null,
      packageSnapshot: pkg ? snapshotPackage(pkg) : null,
      attachments: normaliseAttachments(req.body.attachments),
      priority: req.body.priority || null,
      eventImageUrl: req.body.eventImageUrl || null,
      changeRequests: (req.body.changes || []).map((change) => ({
        changeType: change.changeType,
        itemKind: change.itemKind ?? "Item",
        category: change.category?.trim(),
        item: change.item?.trim(),
        qty: change.qty ?? 1,
        status: "Pending",
        requestedAt: new Date(),
      })),
      customizeRequests: newCustomizeRequests(req.body.customizeRequests, new Date()),
      priceEnquiry: req.body.priceEnquiry
        ? {
            answers: req.body.priceEnquiry.answers || [],
            customerNote: req.body.priceEnquiry.customerNote || null,
          }
        : undefined,
      pricing: {
        basePrice: req.body.basePrice ?? null,
        // 0 when neither the request nor the package specifies a GST rate —
        // GST is never assumed (see PricingSchema.taxRatePct's own comment).
        taxRatePct:
          req.body.taxRatePct ??
          pkg?.step3_policiesAndCharges?.gstRatePercent ??
          0,
      },
    });

    applyPricingBreakdown(enquiry);
    await enquiry.save();

    const conflictDetected = await detectConflict(vendorId, enquiry.eventDate);

    notifyVendor("enquiry.new", {
      ...contextFromDeal(enquiry),
      conflict: conflictDetected,
      requestCount:
        (enquiry.changeRequests?.length || 0) + (enquiry.customizeRequests?.length || 0),
    });

    return res.status(201).json({
      status: "SUCCESS",
      message: "Enquiry created",
      enquiry: withEnquiryDetails(enquiry),
      conflictDetected,
    });
  } catch (error) {
    return failed(res, "Failed to create enquiry", error);
  }
};

/**
 * @desc    Get vendor enquiries (filtered, paginated)
 * @route   GET /api/enquiries/vendor/:vendorId?status=NewEnquiry&page=1&limit=20
 */
export const getVendorEnquiries = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { status, page = 1, limit = 20 } = req.query;

    const query = { vendorId };
    if (status) query.status = status;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [enquiries, total] = await Promise.all([
      Enquiry.find(query)
        .sort({ receivedAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Enquiry.countDocuments(query),
    ]);

    const results = [];
    for (const enquiry of enquiries) {
      results.push({
        ...withEnquiryDetails(enquiry),
        conflictDetected: await detectConflict(vendorId, enquiry.eventDate),
      });
    }

    return res.status(200).json({
      status: "SUCCESS",
      count: results.length,
      total,
      page: parseInt(page),
      totalPages: Math.ceil(total / parseInt(limit)),
      enquiries: results,
    });
  } catch (error) {
    return failed(res, "Failed to fetch vendor enquiries", error);
  }
};

/**
 * @desc    Get a single enquiry by ID
 * @route   GET /api/enquiries/:enquiryId
 */
export const getEnquiryById = async (req, res) => {
  try {
    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    const conflictDetected = await detectConflict(
      enquiry.vendorId,
      enquiry.eventDate
    );

    return res.status(200).json({
      status: "SUCCESS",
      enquiry: withEnquiryDetails(enquiry),
      conflictDetected,
    });
  } catch (error) {
    return failed(res, "Failed to fetch enquiry", error);
  }
};

/**
 * @desc    Update enquiry status
 * @route   PUT /api/enquiries/:enquiryId/status
 * @body    { status: "Viewed" | "InDiscussion" | "AwaitingResponse" }
 *
 * Only the plain progress statuses. ProposalSent, Converted and Declined each
 * have their own route, which also writes what that status implies (the
 * proposal, the booking, the reason) — setting them bare here left an
 * enquiry "Converted" with no booking or "ProposalSent" with no proposal.
 */
const DIRECTLY_SETTABLE_STATUSES = ["Viewed", "InDiscussion", "AwaitingResponse"];

export const updateEnquiryStatus = async (req, res) => {
  try {
    const { status: newStatus } = req.body;

    if (!newStatus || !DIRECTLY_SETTABLE_STATUSES.includes(newStatus)) {
      return res.status(400).json({
        status: "FAILED",
        message: `status must be one of: ${DIRECTLY_SETTABLE_STATUSES.join(", ")}`,
      });
    }

    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    if (TERMINAL_ENQUIRY_STATUSES.includes(enquiry.status)) {
      return terminal(res, enquiry, "update");
    }

    enquiry.status = newStatus;
    if (newStatus === "Viewed" && !enquiry.viewedAt) {
      enquiry.viewedAt = new Date();
    }
    await enquiry.save();

    return res.status(200).json({
      status: "SUCCESS",
      message: `Enquiry status updated to "${newStatus}"`,
      enquiry: withEnquiryDetails(enquiry),
    });
  } catch (error) {
    return failed(res, "Failed to update enquiry status", error);
  }
};

/**
 * @desc    Submit the customer's requested package changes
 * @route   POST /api/enquiries/:enquiryId/change-requests
 * @body    { changes?: [{ changeType, itemKind?, category, item, qty? }], customizeRequests?: [{ setupId, itemId, requestType, label, quantity?, type?, colours?, volume? }] }
 *
 * The mirror of the booking endpoint: each request lands as Pending and
 * carries no weight in the pricing until the vendor accepts it. Sent after a
 * proposal, it is a revision the vendor answers with a revised quote.
 */
export const requestEnquiryChanges = async (req, res) => {
  try {
    const validation = validateEnquiryRequests(req.body);
    if (!validation.valid) return invalid(res, validation.errors);

    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    if (TERMINAL_ENQUIRY_STATUSES.includes(enquiry.status)) {
      return terminal(res, enquiry, "change");
    }

    const requestedAt = new Date();
    const changes = (req.body.changes || []).map((change) => ({
      changeType: change.changeType,
      itemKind: change.itemKind ?? "Item",
      category: change.category.trim(),
      item: change.item.trim(),
      qty: change.qty ?? 1,
      status: "Pending",
      requestedAt,
    }));
    const customizations = newCustomizeRequests(req.body.customizeRequests, requestedAt);
    const requests = [...changes, ...customizations];

    enquiry.changeRequests.push(...changes);
    enquiry.customizeRequests.push(...customizations);
    markInDiscussion(enquiry);
    await enquiry.save();

    notifyVendor("enquiry.changesRequested", {
      ...contextFromDeal(enquiry),
      requestCount: requests.length,
    });

    return res.status(201).json({
      status: "SUCCESS",
      message: `${requests.length} change request(s) submitted`,
      enquiry: withEnquiryDetails(enquiry),
    });
  } catch (error) {
    return failed(res, "Failed to submit change requests", error);
  }
};

const PRICING_FIELDS = [
  "basePrice",
  "itemsAdded",
  "substituteItemsAdded",
  "addonsAdded",
  "itemsRemoved",
  "addonsRemoved",
  "discountAmount",
  "taxRatePct",
];

const applyPricingFields = (record, pricing) => {
  for (const field of PRICING_FIELDS) {
    if (pricing[field] !== undefined) record.pricing[field] = pricing[field];
  }
  if (pricing.discountLabel !== undefined) {
    record.pricing.discountLabel =
      pricing.discountLabel?.trim() || "Discount Allowed";
  }
  record.pricing.updatedAt = new Date();
};

const toMilestone = (milestone, previous) => ({
  ...(previous ? { _id: previous._id } : {}),
  title: milestone.title.trim(),
  percentage: milestone.percentage ?? null,
  amount: milestone.amount,
  dueDate: milestone.dueDate ? new Date(milestone.dueDate) : null,
  status: milestone.status === "PaymentDue" ? "PaymentDue" : "Pending",
});

const plainMilestones = (milestones) =>
  (milestones || []).map((m) => (m.toObject ? m.toObject() : m));

/**
 * @desc    Apply the vendor's edits to an enquiry, and send them as a proposal
 * @route   PUT /api/enquiries/:enquiryId
 * @body    { changeRequests?: [{ id, status?, qty?, vendorNote? }], customizeRequests?: [{ id, status?, vendorNote? }], pricing?, paymentMilestones?, customAddOns?, notes?, send? }
 *
 * Everything the vendor changes is saved in one call, so a half-applied edit
 * is not reachable: decisions and the price they were agreed at land together
 * or not at all. With `send`, the saved terms go to the customer as the next
 * proposal round — refused while any request is still undecided.
 */
export const updateEnquiry = async (req, res) => {
  try {
    const validation = validateEnquiryUpdate(req.body);
    if (!validation.valid) return invalid(res, validation.errors);

    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    if (TERMINAL_ENQUIRY_STATUSES.includes(enquiry.status)) {
      return terminal(res, enquiry, "change");
    }

    const {
      changeRequests,
      customizeRequests,
      pricing,
      paymentMilestones,
      customAddOns,
      notes,
      send,
    } = req.body;

    let proposalChanged = false;

    const applyDecision = (request, decision) => {
      if (decision.status !== undefined && decision.status !== request.status) {
        request.status = decision.status;
        request.respondedAt = new Date();
        proposalChanged = true;
      }
      const note =
        request.status === "Rejected"
          ? (decision.vendorNote !== undefined ? decision.vendorNote : request.vendorNote)
          : null;
      const trimmed = typeof note === "string" ? note.trim() || null : null;
      if ((request.vendorNote ?? null) !== trimmed) {
        request.vendorNote = trimmed;
        proposalChanged = true;
      }
    };

    if (Array.isArray(changeRequests)) {
      for (const decision of changeRequests) {
        const request = enquiry.changeRequests.id(decision.id);
        if (!request) {
          return notFound(res, `Change request "${decision.id}" not found`);
        }
        if (decision.qty !== undefined && decision.qty !== request.qty) {
          request.qty = decision.qty;
          proposalChanged = true;
        }
        applyDecision(request, decision);
      }
    }

    if (Array.isArray(customizeRequests)) {
      for (const decision of customizeRequests) {
        const request = enquiry.customizeRequests.id(decision.id);
        if (!request) {
          return notFound(res, `Customize request "${decision.id}" not found`);
        }
        applyDecision(request, decision);
      }
    }

    if (Array.isArray(customAddOns) && applyCustomAddOns(enquiry, customAddOns)) {
      proposalChanged = true;
    }

    const previousTotal = enquiry.totalAmount || 0;
    if (pricing) applyPricingFields(enquiry, pricing);

    if (Array.isArray(paymentMilestones)) {
      const byId = new Map(
        (enquiry.paymentMilestones || []).map((m) => [String(m._id), m])
      );
      enquiry.paymentMilestones = paymentMilestones.map((m) =>
        toMilestone(m, m.id ? byId.get(String(m.id)) : null)
      );
      proposalChanged = true;
    }

    if (notes !== undefined) enquiry.notes = notes || null;

    applyPricingBreakdown(enquiry);
    const totalDelta =
      Math.round(((enquiry.totalAmount || 0) - previousTotal) * 100) / 100;
    if (pricing && totalDelta !== 0) proposalChanged = true;

    // A price change without a new plan: the final instalment absorbs the
    // difference, so the plan still adds up to the total.
    const milestones = enquiry.paymentMilestones || [];
    if (pricing && !Array.isArray(paymentMilestones) && milestones.length && totalDelta !== 0) {
      const last = milestones[milestones.length - 1];
      last.amount = Math.max(0, Math.round(((last.amount || 0) + totalDelta) * 100) / 100);
    }

    if (Array.isArray(paymentMilestones) && milestones.length && enquiry.totalAmount > 0) {
      const scheduled = milestones.reduce((sum, m) => sum + (m.amount || 0), 0);
      if (Math.abs(scheduled - enquiry.totalAmount) > milestones.length) {
        return invalid(res, [
          `payment milestones add up to ${Math.round(scheduled)} but the enquiry total is ${Math.round(enquiry.totalAmount)}`,
        ]);
      }
    }

    if (send) {
      const pending = pendingRequests(enquiry);
      if (pending.length > 0) {
        return res.status(409).json({
          status: "FAILED",
          code: "REQUESTS_UNDECIDED",
          message: `Accept or reject every request before sending the proposal (${pending.length} left).`,
        });
      }
      if (proposalChanged || enquiry.status !== "ProposalSent") {
        const now = new Date();
        enquiry.proposalVersion = (enquiry.proposalVersion || 0) + 1;
        enquiry.proposalSentAt = now;
        enquiry.proposalResponse = { status: null, respondedAt: null };
        enquiry.status = "ProposalSent";
        enquiry.set("proposal.customPrice", enquiry.totalAmount);
        enquiry.set("proposal.paymentMilestones", plainMilestones(enquiry.paymentMilestones));
        enquiry.set("proposal.submittedAt", now);
      }
    }

    await enquiry.save();
    if (send) resolveVendorActions(enquiry.vendorId, enquiry.enquiryId);

    return res.status(200).json({
      status: "SUCCESS",
      message: send ? "Proposal sent" : "Enquiry updated",
      enquiry: withEnquiryDetails(enquiry),
    });
  } catch (error) {
    return failed(res, "Failed to update enquiry", error);
  }
};

/**
 * @desc    Send proposal details for an enquiry
 * @route   PUT /api/enquiries/:enquiryId/proposal
 *
 * The proposal is the vendor's answer, so it closes the customise step: the
 * pricing rows are frozen into `totalAmount` and the enquiry moves to
 * ProposalSent.
 */
export const sendProposal = async (req, res) => {
  try {
    const validation = validateSendProposal(req.body);
    if (!validation.valid) return invalid(res, validation.errors);

    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    if (TERMINAL_ENQUIRY_STATUSES.includes(enquiry.status)) {
      return terminal(res, enquiry, "send a proposal for");
    }

    const {
      customPrice,
      pricing,
      paymentMilestones,
      lineItems,
      customAddons,
      vendorNotes,
      terms,
      attachments,
      mediaUrls,
    } = req.body;

    if (pricing) applyPricingFields(enquiry, pricing);
    const breakdown = applyPricingBreakdown(enquiry);

    enquiry.proposal = {
      // An explicit customPrice still wins, so a vendor can quote a round
      // figure that does not fall out of the rows.
      customPrice: customPrice ?? breakdown.finalAmount,
      paymentMilestones: (paymentMilestones || []).map((milestone) => ({
        title: milestone.title.trim(),
        percentage: milestone.percentage ?? null,
        amount: milestone.amount,
        dueDate: milestone.dueDate ? new Date(milestone.dueDate) : null,
        status: milestone.status === "PaymentDue" ? "PaymentDue" : "Pending",
      })),
      lineItems: lineItems || [],
      customAddons: (customAddons || []).map((addon) => ({
        name: addon.name.trim(),
        qty: addon.qty ?? 1,
        price: addon.price ?? 0,
      })),
      vendorNotes: vendorNotes || null,
      terms: terms || null,
      attachments: normaliseAttachments(attachments),
      mediaUrls: mediaUrls || [],
      submittedAt: new Date(),
    };
    enquiry.status = "ProposalSent";
    enquiry.proposalSentAt = new Date();

    await enquiry.save();
    // The vendor has answered: the enquiry leaves "actions required".
    resolveVendorActions(enquiry.vendorId, enquiry.enquiryId);
    customerWhatsApp.vendorResponse(enquiry);

    return res.status(200).json({
      status: "SUCCESS",
      message: "Proposal sent successfully",
      enquiry: withEnquiryDetails(enquiry),
    });
  } catch (error) {
    return failed(res, "Failed to send proposal", error);
  }
};

/**
 * @desc    Convert an enquiry to a booking
 * @route   POST /api/enquiries/:enquiryId/convert
 * @body    { packageId?, paymentType?, totalAmount?, paymentMilestones?, ... }
 *
 * The booking inherits the enquiry's snapshot, decisions and pricing, so the
 * price the customer accepted is the price the booking opens at.
 */
export const convertEnquiryToBooking = async (req, res) => {
  try {
    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    if (enquiry.status === "Converted") {
      return res.status(400).json({
        status: "FAILED",
        message: "Enquiry already converted to a booking",
        bookingId: enquiry.convertedBookingId,
      });
    }

    if (enquiry.status === "Declined") {
      return terminal(res, enquiry, "convert");
    }

    if (!enquiry.eventDate) {
      return res.status(400).json({
        status: "FAILED",
        message: "Enquiry has no eventDate, which a booking requires",
      });
    }

    const packageId = req.body.packageId || enquiry.packageId;
    if (!packageId) {
      return res.status(400).json({
        status: "FAILED",
        message: "packageId is required to convert enquiry to booking",
      });
    }

    const paymentType = req.body.paymentType || "AdvancePaid";
    if (!PAYMENT_TYPES.includes(paymentType)) {
      return invalid(res, [
        `paymentType must be one of: ${PAYMENT_TYPES.join(", ")}`,
      ]);
    }

    const pkg = await Package.findById(packageId);
    if (!pkg) return notFound(res, "Package not found");
    if (!(await isSameVendor(pkg.vendorId, enquiry.vendorId))) {
      return res.status(400).json({ status: "FAILED", message: "That package belongs to a different vendor" });
    }

    // The enquiry's own snapshot is the one the customer agreed to — but only
    // for the variant the enquiry was about. Converting onto a different
    // variant re-snapshots it, otherwise the booking would point at one
    // variant while describing another.
    const sameVariantAsEnquiry =
      enquiry.packageId && String(enquiry.packageId) === String(pkg._id);
    const enquirySnapshot = enquiry.packageSnapshot?.toObject?.() ?? enquiry.packageSnapshot;
    const packageSnapshot =
      sameVariantAsEnquiry && enquirySnapshot ? enquirySnapshot : snapshotPackage(pkg);

    // Claim the enquiry before creating anything, so a double tap (or two
    // devices) cannot turn one enquiry into two bookings: only the request
    // that sets convertedBookingId goes on.
    const bookingObjectId = new mongoose.Types.ObjectId();
    const claim = await Enquiry.updateOne(
      { _id: enquiry._id, convertedBookingId: null, status: { $nin: ["Converted", "Declined"] } },
      { $set: { convertedBookingId: bookingObjectId } }
    );
    if (!claim.modifiedCount) {
      return res.status(409).json({
        status: "FAILED",
        message: "This enquiry is already being converted to a booking",
      });
    }

    const booking = new Booking({
      _id: bookingObjectId,
      bookingId: generateISTId("EVTY"),
      vendorId: enquiry.vendorId,
      packageId: pkg._id,
      packageGroupId: packageGroupIdOf(pkg),
      customer: enquiry.customer,
      eventType: enquiry.eventType,
      eventDate: enquiry.eventDate,
      guestRange:
        enquiry.guestCountMin != null || enquiry.guestCountMax != null
          ? { min: enquiry.guestCountMin, max: enquiry.guestCountMax }
          : undefined,
      location: enquiry.location,
      mapLink: enquiry.mapLink,
      startTime: enquiry.startTime,
      endTime: enquiry.endTime,
      packageSnapshot,
      paymentType,
      status: "NewBooking",
      // Decisions carry over as made — an accepted addition stays accepted.
      changeRequests: enquiry.changeRequests.map((request) =>
        request.toObject ? request.toObject() : request
      ),
      customizeRequests: (enquiry.customizeRequests || []).map((request) =>
        request.toObject ? request.toObject() : request
      ),
      customAddOns: (enquiry.customAddOns || []).map((addOn) =>
        addOn.toObject ? addOn.toObject() : addOn
      ),
      // basePrice falls back to the package price (in the breakdown), never
      // to proposal.customPrice: that is the proposal's FINAL amount —
      // additions and tax included — and the rows copied here would be added
      // and taxed on top of it a second time.
      pricing: {
        ...(enquiry.pricing?.toObject?.() ?? enquiry.pricing ?? {}),
        basePrice: enquiry.pricing?.basePrice ?? null,
      },
      paymentMilestones: req.body.paymentMilestones?.length
        ? req.body.paymentMilestones
        : plainMilestones(
            enquiry.paymentMilestones?.length
              ? enquiry.paymentMilestones
              : enquiry.proposal?.paymentMilestones
          ),
      totalReceived: 0,
      notes: req.body.notes || enquiry.proposal?.vendorNotes || enquiry.notes || null,
    });

    applyPricingBreakdown(booking);
    if (req.body.totalAmount != null) booking.totalAmount = req.body.totalAmount;
    try {
      await booking.save();
    } catch (error) {
      // Release the claim so the vendor can retry.
      await Enquiry.updateOne(
        { _id: enquiry._id, convertedBookingId: bookingObjectId },
        { $set: { convertedBookingId: null } }
      );
      throw error;
    }

    enquiry.status = "Converted";
    enquiry.convertedBookingId = booking._id;
    enquiry.convertedAt = new Date();
    await enquiry.save();
    resolveVendorActions(enquiry.vendorId, enquiry.enquiryId);

    return res.status(201).json({
      status: "SUCCESS",
      message: "Enquiry converted to booking",
      booking: withPricingBreakdown(booking),
      enquiry: withEnquiryDetails(enquiry),
    });
  } catch (error) {
    return failed(res, "Failed to convert enquiry to booking", error);
  }
};

/**
 * @desc    The customer's answer to the vendor's latest proposal
 * @route   PUT /api/enquiries/:enquiryId/proposal-response
 * @body    { status: "Accepted" | "Declined", reason?, proposalVersion? }
 *
 * Declining closes the enquiry. Accepting records the answer; turning it into
 * a booking stays with POST /:enquiryId/convert. A proposalVersion that is not
 * the latest is refused, so nobody answers terms the vendor has since changed.
 */
export const respondToEnquiryProposal = async (req, res) => {
  try {
    const validation = validateEnquiryProposalResponse(req.body);
    if (!validation.valid) return invalid(res, validation.errors);

    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    if (TERMINAL_ENQUIRY_STATUSES.includes(enquiry.status)) {
      return terminal(res, enquiry, "answer");
    }
    if (enquiry.status !== "ProposalSent") {
      return res.status(409).json({
        status: "FAILED",
        code: "NO_PROPOSAL",
        message: "There is no proposal waiting for an answer on this enquiry.",
      });
    }

    const { status, reason, proposalVersion } = req.body;
    if (
      proposalVersion !== undefined &&
      proposalVersion !== null &&
      proposalVersion !== (enquiry.proposalVersion || 0)
    ) {
      return res.status(409).json({
        status: "FAILED",
        code: "PROPOSAL_CHANGED",
        message: "The vendor has changed this proposal. Review the latest one first.",
        proposalVersion: enquiry.proposalVersion || 0,
      });
    }

    const now = new Date();
    enquiry.proposalResponse = { status, respondedAt: now };
    if (status === "Declined") {
      enquiry.status = "Declined";
      enquiry.declinedAt = now;
      enquiry.declinedBy = "Customer";
      enquiry.declineReason = reason?.trim() || null;
    }
    await enquiry.save();

    return res.status(200).json({
      status: "SUCCESS",
      message: status === "Declined" ? "Proposal declined" : "Proposal accepted",
      enquiry: withEnquiryDetails(enquiry),
    });
  } catch (error) {
    return failed(res, "Failed to answer the proposal", error);
  }
};

/**
 * @desc    Decline an enquiry
 * @route   PUT /api/enquiries/:enquiryId/decline
 * @body    { reason? }
 */
export const declineEnquiry = async (req, res) => {
  try {
    const enquiry = await findEnquiry(req.params.enquiryId);
    if (!enquiry) return notFound(res, "Enquiry not found");

    if (TERMINAL_ENQUIRY_STATUSES.includes(enquiry.status)) {
      return terminal(res, enquiry, "decline");
    }

    enquiry.status = "Declined";
    enquiry.declinedAt = new Date();
    enquiry.declinedBy = "Vendor";
    enquiry.declineReason = req.body?.reason?.trim() || null;
    await enquiry.save();
    resolveVendorActions(enquiry.vendorId, enquiry.enquiryId);

    return res.status(200).json({
      status: "SUCCESS",
      message: "Enquiry declined",
      enquiry: withEnquiryDetails(enquiry),
    });
  } catch (error) {
    return failed(res, "Failed to decline enquiry", error);
  }
};

/**
 * @desc    Save proposal draft for an enquiry
 * @route   PUT /api/enquiries/:enquiryId/draft
 */
export const saveDraft = async (req, res) => {
  try {
    const { enquiryId } = req.params;
    const { customiseData, pricing, termsAndPolicies, attachments, termsAttachmentUrl } = req.body;

    let enquiry;
    if (enquiryId.startsWith("ENQ")) {
      enquiry = await Enquiry.findOne({ enquiryId });
    } else {
      enquiry = await Enquiry.findById(enquiryId);
    }

    if (!enquiry) {
      return res
        .status(404)
        .json({ status: "FAILED", message: "Enquiry not found" });
    }

    if (enquiry.status === "Converted" || enquiry.status === "Declined") {
      return res.status(400).json({
        status: "FAILED",
        message: "Cannot save draft for a converted or declined enquiry",
      });
    }

    // The draft is stored in `proposal` itself, so once a proposal has gone
    // to the customer a "draft" would silently rewrite what they were sent.
    // Revisions go through PUT /:enquiryId/proposal instead.
    if (enquiry.status === "ProposalSent") {
      return res.status(409).json({
        status: "FAILED",
        message: "This proposal has already been sent — send an updated proposal instead of saving a draft",
      });
    }

    if (customiseData) {
      enquiry.customiseData = customiseData;
    }

    // Only what this draft sent: spreading `undefined` over a proposal that
    // has none yet failed validation, so a draft holding just the form state
    // (customiseData) could never be saved.
    if (pricing !== undefined) enquiry.set("proposal.pricing", pricing);
    if (termsAndPolicies !== undefined) enquiry.set("proposal.termsAndPolicies", termsAndPolicies);
    if (termsAttachmentUrl !== undefined) enquiry.set("proposal.termsAttachmentUrl", termsAttachmentUrl);
    if (attachments !== undefined) enquiry.set("proposal.attachments", attachments);

    await enquiry.save();

    return res.status(200).json({
      status: "SUCCESS",
      message: "Draft saved successfully",
      enquiry,
    });
  } catch (error) {
    console.error("Save Draft Error:", error);
    return res.status(500).json({
      status: "ERROR",
      message: "Failed to save draft",
      error: error.message,
    });
  }
};
