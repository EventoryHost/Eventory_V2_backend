import mongoose from "mongoose";
import { notifyPackageGroup } from "../services/vendorNotificationService.js";
import Package, { PACKAGE_STATUSES } from "../models/Package.js";
import Vendor from "../models/Vendor.js";
import { getModelForVendor } from "../utils/modelRegistry.js";
import {
  EM_ITEM_TYPES,
  EM_ITEM_STATUSES,
  EM_DOC_KEYS,
} from "../models/schemas/emActionSchema.js";
import {
  buildGroupFilter,
  buildGroupFilterFromPackageId,
  normalizeGroupId,
} from "../utils/packageGroup.js";
import {
  VariantError,
  sendVariantError,
  validateVariantName,
  withinGroup,
  assertVariantNameAvailable,
  isSameVendor,
  createVariantFromSource,
} from "../services/packageVariantService.js";
import {
  approveGroup,
  getGroupAction,
  upsertReviewItem,
  removeReviewItem,
  raiseActionGroup,
  rejectGroup,
  goLiveGroup,
  pauseGroup,
  resumeGroup,
  ReviewTransitionError,
} from "../services/packageReviewService.js";
import { escapeRegex } from "../utils/escapeRegex.js";

/**
 * The EM review surface.
 *
 * Every decision applies to a package group, never to a single variant —
 * approving one variant and leaving its siblings Under Review would put half a
 * package on the marketplace. The per-packageId endpoints are kept for the
 * existing EM panel, but they resolve the id to its group first.
 */

const sendReviewError = (res, error, fallback) => {
  if (error instanceof ReviewTransitionError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      ...(error.details || {}),
    });
  }
  return res
    .status(500)
    .json({ success: false, message: fallback, error: error.message });
};

/** Resolve either a :packageGroupId or a :packageId route param to a group filter. */
const resolveGroupFilter = async (req) => {
  const { packageGroupId, packageId } = req.params;
  if (packageGroupId) {
    if (!String(packageGroupId).trim()) return null;
    return buildGroupFilter(packageGroupId);
  }
  return buildGroupFilterFromPackageId(packageId);
};

/** Normalise one review row. Returns { error } for a bad payload. */
const parseItem = (item) => {
  const type = item?.type ?? "StepReview";
  if (!EM_ITEM_TYPES.includes(type)) {
    return { error: `type must be one of: ${EM_ITEM_TYPES.join(", ")}` };
  }

  const status = item?.status ?? "Rejected";
  if (!EM_ITEM_STATUSES.includes(status)) {
    return { error: `status must be one of: ${EM_ITEM_STATUSES.join(", ")}` };
  }

  const note = typeof item?.note === "string" ? item.note.trim() : "";
  // Only a Rejected row is shown to the vendor, so only it needs to say why.
  if (status === "Rejected" && !note) {
    return { error: "A Rejected item needs a non-empty note" };
  }

  // The app drives its uploader from docKey, so a document row without one
  // gives the vendor something they cannot action.
  const docKey = item?.docKey ?? null;
  if (type === "DocumentRequired") {
    if (!EM_DOC_KEYS.includes(docKey)) {
      return { error: `A DocumentRequired item needs a docKey: ${EM_DOC_KEYS.join(", ")}` };
    }
  } else if (docKey !== null) {
    return { error: "docKey only applies to a DocumentRequired item" };
  }

  return { item: { type, docKey, label: item?.label?.trim(), note, status } };
};

/**
 * Normalise a raise-action body into the emAction shape. `items` is optional:
 * omit it to send back the review already built through review-item.
 */
const parseAction = (body) => {
  const { reasonCategory, summary, items } = body || {};

  if (items !== undefined && (!Array.isArray(items) || items.length === 0)) {
    return { error: "items must be a non-empty array when provided" };
  }

  const parsed = [];
  for (const item of items || []) {
    const { error, item: row } = parseItem(item);
    if (error) return { error };
    parsed.push(row);
  }

  return {
    action: {
      reasonCategory: reasonCategory?.trim(),
      summary: summary?.trim(),
      items: items === undefined ? undefined : parsed,
    },
  };
};

// GET /api/admin/packages/review-queue
export const getReviewQueue = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      search,
      status,
      sortBy = "updatedAt",
      sortOrder = "desc",
    } = req.query;
    const skip = (page - 1) * limit;
    const dir = sortOrder === "asc" ? 1 : -1;

    const ALLOWED_QUEUE_STATUSES = ["Under Review", "Action Required", "Approved"];
    const matchStage =
      status && status !== "All" && ALLOWED_QUEUE_STATUSES.includes(String(status))
        ? { packageStatus: String(status) }
        : { packageStatus: { $in: ALLOWED_QUEUE_STATUSES } };
    if (search) {
      const rx = { $regex: escapeRegex(String(search).slice(0, 100)), $options: "i" };
      const vendors = await Vendor.find({ businessName: rx }).select("id").lean();
      const matchingVendorIds = vendors.map(v => v.id);

      matchStage.$or = [
        { "step1_eventAndCrew.packageName": rx },
        { vendorId: { $in: matchingVendorIds } }
      ];
    }

    const pipeline = [{ $match: matchStage }];

    if (sortBy === "price") {
      pipeline.push({
        $addFields: {
          sortVal: {
            $ifNull: [
              "$step2_productsAndPricing.totalPackagePrice",
              { $ifNull: ["$step3_policiesAndCharges.packagePricing.price", 0] },
            ],
          },
        },
      });
    } else if (sortBy === "packageName") {
      pipeline.push({
        $addFields: {
          sortVal: { $toLower: { $ifNull: ["$step1_eventAndCrew.packageName", ""] } },
        },
      });
    } else if (sortBy === "createdAt") {
      pipeline.push({
        $addFields: {
          sortVal: "$createdAt",
        },
      });
    } else if (sortBy === "submittedAt") {
      pipeline.push({
        $addFields: {
          sortVal: { $ifNull: ["$submission.submittedAt", "$updatedAt"] },
        },
      });
    } else if (sortBy === "assignedEmName") {
      pipeline.push({
        $addFields: {
          sortVal: { $toLower: { $ifNull: ["$assignedEmName", ""] } },
        },
      });
    } else if (sortBy === "packageStatus") {
      pipeline.push({
        $addFields: {
          sortVal: { $toLower: { $ifNull: ["$packageStatus", ""] } },
        },
      });
    } else if (sortBy === "vendor") {
      pipeline.push(
        {
          $lookup: {
            from: "vendors",
            localField: "vendorId",
            foreignField: "id",
            as: "vendorDoc",
          },
        },
        {
          $addFields: {
            sortVal: {
              $toLower: {
                $ifNull: [{ $arrayElemAt: ["$vendorDoc.businessName", 0] }, ""],
              },
            },
          },
        }
      );
    } else {
      pipeline.push({
        $addFields: {
          sortVal: "$updatedAt",
        },
      });
    }

    pipeline.push(
      { $sort: { sortVal: dir, updatedAt: -1 } },
      {
        $group: {
          _id: { $ifNull: ["$packageGroupId", "$_id"] },
          variants: { $push: "$$ROOT" },
          sortVal: { $first: "$sortVal" },
          updatedAt: { $first: "$updatedAt" },
          createdAt: { $first: "$createdAt" },
        },
      },
      { $sort: { sortVal: dir, updatedAt: -1 } },
      { $skip: skip },
      { $limit: parseInt(limit) }
    );

    const groupsRaw = await Package.aggregate(pipeline);

    const vendorIds = [...new Set(groupsRaw.flatMap(g => g.variants.map(v => v.vendorId)))];
    const vendors = await Vendor.find({ id: { $in: vendorIds } })
      .select("id businessName city phone isVerified vendorType")
      .lean();

    const vendorMap = {};
    vendors.forEach(v => vendorMap[v.id] = v);

    // The review state belongs to the group, so surface it once on the group
    // rather than making the panel dig it out of an arbitrary variant.
    const groups = groupsRaw.map(g => ({
      ...g,
      emAction: g.variants[0]?.emAction || null,
      submission: g.variants[0]?.submission || null,
      variants: g.variants.map(v => ({
        ...v,
        vendorId: vendorMap[v.vendorId] || v.vendorId
      }))
    }));

    const counts = await Package.aggregate([
      { $match: matchStage },
      { $group: { _id: { $ifNull: ["$packageGroupId", "$_id"] } } },
      { $count: "total" }
    ]);
    const total = counts.length > 0 ? counts[0].total : 0;

    res.status(200).json({
      success: true,
      data: groups,
      pagination: {
        total,
        page: parseInt(page),
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/admin/packages/review-queue/count
export const getReviewQueueCount = async (req, res) => {
  try {
    const counts = await Package.aggregate([
      { $match: { packageStatus: "Under Review" } },
      { $group: { _id: { $ifNull: ["$packageGroupId", "$_id"] } } },
      { $count: "total" }
    ]);
    const count = counts.length > 0 ? counts[0].total : 0;
    res.status(200).json({ success: true, count });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/admin/packages/:packageId
export const getPackageDetails = async (req, res) => {
  try {
    const pkgRaw = await Package.findById(req.params.packageId).select("+commercial").lean();
    if (!pkgRaw) return res.status(404).json({ success: false, message: "Package not found" });

    const vendor = await Vendor.findOne({ id: pkgRaw.vendorId }).lean();
    const pkg = { ...pkgRaw, vendorId: vendor || pkgRaw.vendorId };

    res.status(200).json({ success: true, data: pkg });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/admin/packages/group/:packageGroupId/approve
 * PUT /api/admin/packages/:packageId/approve
 *
 * Clears the package for sale. It does NOT publish it — the vendor presses Go
 * Live once approved.
 */
export const approvePackage = async (req, res) => {
  try {
    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }

    const result = await approveGroup(groupFilter, { by: req.body?.reviewedBy });
    const data = await Package.find(groupFilter).lean();
    notifyPackageGroup("package.approved", groupFilter, {
      resolveActions: ["package.changesNeeded", "package.documentsRequired"],
    });

    res.status(200).json({
      success: true,
      packageStatus: result.to,
      count: result.matched,
      commercial: result.commercial,
      data,
    });
  } catch (error) {
    sendReviewError(res, error, "Failed to approve package");
  }
};

/**
 * PUT /api/admin/packages/group/:packageGroupId/raise-action
 * PUT /api/admin/packages/:packageId/raise-action
 * Body: { reasonCategory?, summary?, items?: [{ type?, label?, note, status? }] }
 *
 * Sends the package back to the vendor with the fixes. Omit `items` to send
 * back the review already built through review-item. Recoverable: the vendor
 * edits and resubmits. A terminal refusal is rejectPackage.
 */
const DOC_LABELS = {
  fssai: "your FSSAI licence",
  tradeLicense: "your trade licence",
  gst: "your GST certificate",
};

/**
 * Tells the vendor their package came back from review. When every open row
 * only asks for a business document, it is "Documents required" (opens the
 * uploader); anything else to fix makes it "Changes needed". Never throws.
 */
const notifyReviewRaised = async (groupFilter, reason) => {
  try {
    const open = ((await getGroupAction(groupFilter))?.items || []).filter((i) => i.status === "Rejected");
    const docs = open.filter((i) => i.type === "DocumentRequired");
    if (open.length && docs.length === open.length) {
      const labels = [...new Set(docs.map((d) => DOC_LABELS[d.docKey] || d.label).filter(Boolean))];
      return notifyPackageGroup("package.documentsRequired", groupFilter, {
        reason,
        documentLabels: labels.length ? labels.join(" and ") : null,
      });
    }
    return notifyPackageGroup("package.changesNeeded", groupFilter, { reason });
  } catch (error) {
    console.error("[notify] package review raised failed:", error.message);
    return null;
  }
};

export const raiseAction = async (req, res) => {
  try {
    const { error, action } = parseAction(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }

    const result = await raiseActionGroup(groupFilter, {
      action,
      by: req.body?.reviewedBy,
    });
    const data = await Package.find(groupFilter).lean();
    notifyReviewRaised(groupFilter, action?.summary?.trim() || null);

    res.status(200).json({
      success: true,
      packageStatus: result.to,
      count: result.matched,
      data,
    });
  } catch (err) {
    sendReviewError(res, err, "Failed to raise action");
  }
};

/**
 * PUT /api/admin/packages/group/:packageGroupId/review-item
 * PUT /api/admin/packages/:packageId/review-item
 * Body: { label?, note?, status?, itemId? }
 *
 * Records one row of the review as the EM works through the package. A row is
 * matched by `itemId`, or by `label`, so reviewing "Step 1" twice updates that
 * row rather than adding a second one. Anything can be labelled — "Step 1",
 * "Document Requirements", or nothing at all.
 *
 * This never changes packageStatus; the EM finishes with raise-action.
 */
export const reviewItem = async (req, res) => {
  try {
    const { itemId, label, note } = req.body || {};
    // A rejection bullet carries only a note, so a label is not always needed —
    // but a row with none of the three says nothing at all.
    if (!itemId && !label?.trim() && !note?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Provide a label or a note, or an itemId of an existing row",
      });
    }

    const { error, item } = parseItem(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }

    const result = await upsertReviewItem(groupFilter, { itemId, ...item });

    res.status(200).json({
      success: true,
      count: result.matched,
      emAction: result.emAction,
    });
  } catch (err) {
    sendReviewError(res, err, "Failed to save review item");
  }
};

/**
 * DELETE /api/admin/packages/group/:packageGroupId/review-item/:itemId
 * DELETE /api/admin/packages/:packageId/review-item/:itemId
 */
export const deleteReviewItem = async (req, res) => {
  try {
    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }

    const result = await removeReviewItem(groupFilter, req.params.itemId);

    res.status(200).json({
      success: true,
      count: result.matched,
      emAction: result.emAction,
    });
  } catch (error) {
    sendReviewError(res, error, "Failed to remove review item");
  }
};

/**
 * PUT /api/admin/packages/:packageId/request-fix
 * Body: { notes }
 *
 * The legacy shape, which used to throw the notes away. It now sends back the
 * review built up through review-item, with `notes` as the general summary.
 */
export const requestFix = async (req, res) => {
  try {
    const { notes, summary, reasonCategory } = req.body || {};
    const actionSummary = (summary || notes || "").trim();

    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }

    // `notes` on its own is the whole review for this legacy shape. A summary
    // renders no row on the card, so record it as one rather than sending the
    // vendor back a card with nothing to act on.
    const current = await getGroupAction(groupFilter);
    const hasRows = (current?.items || []).some((i) => i.status === "Rejected");
    if (!hasRows && actionSummary) {
      await upsertReviewItem(groupFilter, {
        type: "Custom",
        label: reasonCategory ? `Category: ${reasonCategory}` : undefined,
        note: actionSummary,
        status: "Rejected",
      });
    }

    const result = await raiseActionGroup(groupFilter, {
      action: {
        summary: actionSummary,
        reasonCategory: reasonCategory || undefined,
      },
      by: req.body?.reviewedBy || req.adminUser?.username || "Admin",
    });
    const data = await Package.find(groupFilter).lean();
    notifyReviewRaised(groupFilter, actionSummary || null);

    res.status(200).json({
      success: true,
      packageStatus: result.to,
      count: result.matched,
      data,
    });
  } catch (error) {
    sendReviewError(res, error, "Failed to request fix");
  }
};

/**
 * PUT /api/admin/packages/group/:packageGroupId/reject
 * PUT /api/admin/packages/:packageId/reject
 * Body: { reason?: { category, summary, items } } or { reasonCategory, notes/summary }
 *
 * Terminal: the package is soft-deleted and does not come back for review.
 */
export const rejectPackage = async (req, res) => {
  try {
    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }

    let reason = req.body?.reason;
    if (typeof reason === "string") {
      reason = { category: req.body?.reasonCategory || "Other", summary: reason };
    } else if (!reason && req.body?.reasonCategory) {
      reason = { category: req.body.reasonCategory, summary: req.body.summary || req.body.notes || "" };
    }

    const result = await rejectGroup(groupFilter, {
      reason,
      by: req.body?.reviewedBy || req.adminUser?.username || "Admin",
    });
    const data = await Package.find(groupFilter).lean();
    notifyPackageGroup("package.rejected", groupFilter, {
      reason: reason?.summary?.trim() || null,
      resolveActions: ["package.approved", "package.changesNeeded", "package.documentsRequired"],
    });

    res.status(200).json({
      success: true,
      packageStatus: result.to,
      count: result.matched,
      data,
    });
  } catch (error) {
    sendReviewError(res, error, "Failed to reject package");
  }
};

// GET /api/admin/packages/group/:packageGroupId
export const getPackageGroup = async (req, res) => {
  try {
    const packagesRaw = await Package.find(
      await buildGroupFilter(req.params.packageGroupId)
    )
      .select("+commercial")
      .lean();

    const vendorIds = [...new Set(packagesRaw.map(p => p.vendorId))];
    const vendors = await Vendor.find({ id: { $in: vendorIds } }).lean();

    const vendorMap = {};
    vendors.forEach(v => vendorMap[v.id] = v);

    const packages = packagesRaw.map(p => ({
      ...p,
      vendorId: vendorMap[p.vendorId] || p.vendorId
    }));

    res.status(200).json({ success: true, data: packages });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Admin library, paginated by LOGICAL PACKAGE rather than by document.
 * Paginating documents split a package's variants across pages; here a page
 * holds N whole packages, and each lists every one of its variants — also the
 * ones that don't match the filters (a package matches when any variant does).
 */
const sendGroupedPackages = async (res, query, { page, limit }) => {
  const pageN = Math.max(1, parseInt(page) || 1);
  const limitN = Math.min(100, Math.max(1, parseInt(limit) || 10));
  const groupKey = { $toString: { $ifNull: ["$packageGroupId", "$_id"] } };

  const [facet] = await Package.aggregate([
    { $match: query },
    { $group: { _id: groupKey, lastUpdated: { $max: "$updatedAt" } } },
    { $sort: { lastUpdated: -1, _id: 1 } },
    {
      $facet: {
        page: [{ $skip: (pageN - 1) * limitN }, { $limit: limitN }],
        total: [{ $count: "n" }],
      },
    },
  ]);
  const groupIds = facet.page.map((g) => g._id);
  const total = facet.total[0]?.n ?? 0;

  // aggregate() does not cast, so legacy ObjectId group ids (and pre-group
  // documents, keyed by their own _id) are matched in both BSON forms.
  const objectIds = groupIds
    .filter((id) => mongoose.isValidObjectId(id) && /^[0-9a-f]{24}$/i.test(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const docs = groupIds.length
    ? await Package.aggregate([
        {
          $match: {
            $or: [
              { packageGroupId: { $in: [...groupIds, ...objectIds] } },
              { _id: { $in: objectIds }, packageGroupId: { $in: [null] } },
            ],
          },
        },
        { $sort: { createdAt: 1, _id: 1 } },
      ])
    : [];

  const vendorIds = [...new Set(docs.map((p) => String(p.vendorId || "")).filter(Boolean))];
  const vendorObjectIds = vendorIds.filter((v) => mongoose.isValidObjectId(v));
  const vendors = await Vendor.find({
    $or: [{ id: { $in: vendorIds } }, ...(vendorObjectIds.length ? [{ _id: { $in: vendorObjectIds } }] : [])],
  })
    .select("id businessName pocName isIndividual")
    .lean();
  const vendorMap = {};
  vendors.forEach((v) => {
    vendorMap[v.id] = v;
    vendorMap[String(v._id)] = v;
  });

  const byGroup = new Map(groupIds.map((id) => [id, []]));
  for (const doc of docs) {
    const key = normalizeGroupId(doc.packageGroupId) ?? String(doc._id);
    byGroup.get(key)?.push({ ...doc, vendorId: vendorMap[String(doc.vendorId || "")] || doc.vendorId });
  }

  const data = groupIds.map((id) => {
    const variants = byGroup.get(id) || [];
    const anchor = variants[0] || {};
    const vendorRefs = new Set(variants.map((v) => String(v.vendorId?.id ?? v.vendorId ?? "")));
    return {
      packageGroupId: id,
      packageName: anchor.step1_eventAndCrew?.packageName ?? null,
      vendorType: anchor.vendorType ?? null,
      vendorId: anchor.vendorId ?? null,
      variantCount: variants.length,
      liveVariantCount: variants.filter((v) => v.packageStatus === "Live").length,
      // Flags data that needs the migration's manual-review list, so the
      // admin sees it rather than a silently merged package.
      integrityWarnings: vendorRefs.size > 1 ? ["VARIANTS_HAVE_DIFFERENT_VENDORS"] : [],
      variants,
    };
  });

  return res.status(200).json({
    success: true,
    data,
    pagination: { total, page: pageN, pages: Math.ceil(total / limitN), groupedBy: "package" },
  });
};

// GET /api/admin/packages/all
export const getAllPackages = async (req, res) => {
  try {
    const { page = 1, limit = 10, packageStatus, vendorType, vendorId, commercialOutcome } = req.query;
    const skip = (page - 1) * limit;

    const query = {};
    if (packageStatus) query.packageStatus = packageStatus;
    if (vendorType) query.vendorType = vendorType;
    if (vendorId) query.vendorId = vendorId;
    // Commercial Engine publication outcome (APPROVED_FIXED / QUOTE_ONLY /
    // PRICE_REVIEW_REQUIRED); "NEEDS_PRICE_REVIEW" = anything but fixed-price.
    if (commercialOutcome === "NEEDS_PRICE_REVIEW") {
      query["commercial.publicationOutcome"] = { $in: ["QUOTE_ONLY", "PRICE_REVIEW_REQUIRED"] };
    } else if (commercialOutcome) {
      query["commercial.publicationOutcome"] = commercialOutcome;
    }

    if (req.query.groupBy === "package") {
      return sendGroupedPackages(res, query, { page, limit });
    }

    // Admin reads include the (select:false) commercial block.
    const packagesRaw = await Package.find(query)
      .select("+commercial")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    // Package.vendorId holds the vendor's business id ("VEN...") on most
    // documents but a Mongo _id on some (see utils/resolveVendor.js), so the
    // join matches either — a missed join showed the package with no vendor
    // name, which made it unfindable by vendor in the admin library.
    const vendorIds = [...new Set(packagesRaw.map(p => String(p.vendorId || "")).filter(Boolean))];
    const objectIds = vendorIds.filter((v) => mongoose.isValidObjectId(v));
    const vendors = await Vendor.find({
      $or: [{ id: { $in: vendorIds } }, ...(objectIds.length ? [{ _id: { $in: objectIds } }] : [])],
    })
      .select("id businessName pocName isIndividual")
      .lean();

    const vendorMap = {};
    vendors.forEach(v => {
      vendorMap[v.id] = v;
      vendorMap[String(v._id)] = v;
    });

    const packages = packagesRaw.map(p => ({
      ...p,
      vendorId: vendorMap[String(p.vendorId || "")] || p.vendorId
    }));

    const total = await Package.countDocuments(query);

    res.status(200).json({
      success: true,
      data: packages,
      pagination: {
        total,
        page: parseInt(page),
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/admin/packages/:packageId/status
 *
 * The support escape hatch: it bypasses the state machine on purpose, so it
 * stays a single-document write. It cannot publish: Approved and Live only
 * come from approve / go-live, which leave Approved / WentLive audit rows
 * (changed 2026-10-13 — packages went Live through here with no trace).
 * Every other write it makes is recorded in reviewHistory too.
 */
const STATUS_ONLY_VIA_REVIEW = ["Approved", "Live"];

// The audit event for a support status write. Draft has no matching
// REVIEW_EVENTS entry, so it is written without a history row.
const STATUS_WRITE_EVENT = {
  "Under Review": "Submitted",
  "Action Required": "ActionRaised",
  Deleted: "Rejected",
};

export const updatePackageStatus = async (req, res) => {
  try {
    const { packageStatus } = req.body;

    if (!PACKAGE_STATUSES.includes(packageStatus)) {
      return res.status(400).json({ success: false, message: "Invalid package status" });
    }
    if (STATUS_ONLY_VIA_REVIEW.includes(packageStatus)) {
      return res.status(400).json({
        success: false,
        message: `"${packageStatus}" can't be set directly — use approve, then go-live.`,
      });
    }

    // Bringing a soft-deleted variant back must not leave two live variants
    // of the package sharing a name.
    if (packageStatus !== "Deleted") {
      const current = await Package.findById(req.params.packageId).select("packageStatus variantType").lean();
      if (current?.packageStatus === "Deleted") {
        const groupFilter = await buildGroupFilterFromPackageId(req.params.packageId);
        await assertVariantNameAvailable(groupFilter, current.variantType, { excludeId: current._id });
      }
    }

    const event = STATUS_WRITE_EVENT[packageStatus];
    const update = { $set: { packageStatus } };
    if (event) {
      update.$push = {
        reviewHistory: { event, by: req.body?.by || "Admin", at: new Date() },
      };
    }

    const pkg = await Package.findByIdAndUpdate(req.params.packageId, update, { new: true });
    if (!pkg) return res.status(404).json({ success: false, message: "Package not found" });

    res.status(200).json({ success: true, data: pkg });
  } catch (error) {
    if (error instanceof VariantError) return sendVariantError(res, error, "success");
    res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Variant management ─────────────────────────────────────────────────────
//
// A package is every document sharing a packageGroupId; each variant keeps its
// own _id. These endpoints act on ONE variant (or add one to a group) and never
// touch its siblings. Bookings are unaffected by any of them: a booking holds
// the variant's _id plus an immutable packageSnapshot taken when it was booked.

/**
 * POST /api/admin/packages/group/:packageGroupId/variants
 * Body: { variantType, sourceVariantId?, by? }
 * Adds a variant to an existing package by copying one of its variants
 * (sourceVariantId, else the oldest live one). The new variant reuses the
 * group's packageGroupId, vendorId and vendorType, gets a new _id, and starts
 * as a Draft — it goes through review before customers can see it.
 */
export const addVariant = async (req, res) => {
  try {
    const name = validateVariantName(req.body?.variantType);
    const groupFilter = await buildGroupFilter(req.params.packageGroupId);

    // Two spellings of the source: `copyFromPackageId` (the admin package
    // editor's VariantManager) and `sourceVariantId` (the review queue's tabs).
    // Without either, the new variant starts as a blank Draft.
    const sourceId = req.body?.copyFromPackageId ?? req.body?.sourceVariantId;
    if (sourceId !== undefined && !mongoose.isValidObjectId(sourceId)) {
      return res.status(400).json({ success: false, message: "Invalid source variant id" });
    }

    // The group's founding variant fixes vendor, vendor type and group id.
    const anchor = await Package.findOne(groupFilter).sort({ createdAt: 1, _id: 1 }).lean();
    if (!anchor) return res.status(404).json({ success: false, message: "Package not found" });

    const source = sourceId
      ? await Package.findOne(withinGroup(groupFilter, { _id: sourceId })).lean()
      : null;
    if (sourceId && !source) {
      return res.status(404).json({ success: false, message: "Variant to copy from not found in this package" });
    }

    await assertVariantNameAvailable(groupFilter, name);

    let variant;
    if (source) {
      // A copied variant starts with its own clean review state (no inherited
      // EM action, submission count or audit rows from the source).
      variant = await createVariantFromSource(source, name, { resetReview: true });
    } else {
      const groupId = normalizeGroupId(anchor.packageGroupId) ?? String(anchor._id);
      if (!normalizeGroupId(anchor.packageGroupId)) {
        await Package.updateOne({ _id: anchor._id }, { $set: { packageGroupId: groupId } });
      }
      const Model = getModelForVendor(anchor.vendorType);
      variant = await new Model({
        vendorId: anchor.vendorId,
        vendorType: anchor.vendorType,
        packageStatus: "Draft",
        packageGroupId: groupId,
        variantType: name,
        step1_eventAndCrew: {
          packageName: anchor.step1_eventAndCrew?.packageName || "Untitled Package",
          eventCategories: [],
        },
      }).save();
    }

    res.status(201).json({
      success: true,
      data: {
        _id: variant._id,
        packageId: variant._id,
        packageGroupId: variant.packageGroupId,
        vendorId: variant.vendorId,
        variantType: variant.variantType,
        packageStatus: variant.packageStatus,
      },
    });
  } catch (error) {
    if (error instanceof VariantError) return sendVariantError(res, error, "success");
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/admin/packages/:packageId/variant-name
 * Body: { variantType }
 * Renames one variant. Only the display name changes: _id and packageGroupId
 * stay, and existing bookings keep the name frozen in their packageSnapshot.
 * Unlike the vendor rename, allowed in any review state (admin correction).
 */
export const renameVariant = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.packageId)) {
      return res.status(400).json({ success: false, message: "Invalid packageId" });
    }
    const name = validateVariantName(req.body?.variantType);
    const groupFilter = await buildGroupFilterFromPackageId(req.params.packageId);
    if (!groupFilter) return res.status(404).json({ success: false, message: "Package not found" });

    await assertVariantNameAvailable(groupFilter, name, { excludeId: req.params.packageId });
    const pkg = await Package.findByIdAndUpdate(
      req.params.packageId,
      { $set: { variantType: name } },
      { new: true, runValidators: true }
    )
      .select("_id packageGroupId variantType packageStatus vendorId")
      .lean();

    res.status(200).json({ success: true, data: pkg });
  } catch (error) {
    if (error instanceof VariantError) return sendVariantError(res, error, "success");
    res.status(500).json({ success: false, message: error.message });
  }
};

const variantVisibilityHandler = (run, verb) => async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.packageId)) {
      return res.status(400).json({ success: false, message: "Invalid packageId" });
    }
    // A single-document filter: only this variant moves, never its siblings.
    const result = await run({ _id: new mongoose.Types.ObjectId(req.params.packageId) }, {
      by: req.body?.by || "Admin",
    });
    res.status(200).json({ success: true, message: `Variant ${verb}`, packageStatus: result.to });
  } catch (error) {
    sendReviewError(res, error, `Failed to ${verb === "deactivated" ? "deactivate" : "activate"} variant`);
  }
};

/**
 * PUT /api/admin/packages/:packageId/deactivate — Live → Paused, this variant
 * only. It leaves the marketplace (and the PDP variant picker) but keeps its
 * approval; open carts/checkouts holding it are refused at the next quote.
 */
export const deactivateVariant = variantVisibilityHandler(pauseGroup, "deactivated");

/** PUT /api/admin/packages/:packageId/activate — Paused → Live, this variant only. */
export const activateVariant = variantVisibilityHandler(resumeGroup, "activated");



/**
 * PUT /api/admin/packages/:packageId/assign-em
 * PUT /api/admin/packages/group/:packageGroupId/assign-em
 * Body: { emId, emName }
 */
export const assignEmToPackage = async (req, res) => {
  try {
    const { emId, emName } = req.body;
    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package or group not found" });
    }

    const result = await Package.updateMany(groupFilter, {
      $set: { assignedEmId: emId || null, assignedEmName: emName || null },
    });

    res.status(200).json({
      success: true,
      message: "EM assigned to package group successfully",
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/admin/packages/:packageId/go-live
 * PUT /api/admin/packages/group/:packageGroupId/go-live
 * Body: { by?: string }
 */
export const adminGoLive = async (req, res) => {
  try {
    const groupFilter = await resolveGroupFilter(req);
    if (!groupFilter) {
      return res.status(404).json({ success: false, message: "Package or group not found" });
    }

    const by = req.body?.by || req.adminUser?.username || "Admin";
    const result = await goLiveGroup(groupFilter, { by });
    notifyPackageGroup("package.live", groupFilter, { resolveActions: ["package.approved"] });

    res.status(200).json({
      success: true,
      message: "Package went live successfully",
      data: result,
    });
  } catch (error) {
    sendReviewError(res, error, "Failed to go live");
  }
};
