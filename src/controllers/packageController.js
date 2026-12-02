import Package from "../models/Package.js";
import Vendor from "../models/Vendor.js";
import { getModelForVendor } from "../utils/modelRegistry.js";
import { upgradeLegacyDurationKeys } from "../utils/legacyDurationKeys.js";
import { generateISTId } from "../utils/idGenerator.js";
import { escapeRegex } from "../utils/escapeRegex.js";
import { EDITABLE_PACKAGE_COMMERCIAL_KEYS } from "../models/schemas/commercialSchemas.js";
import {
  contextFromPackage,
  notifyPackageGroup,
  notifyVendor,
} from "../services/vendorNotificationService.js";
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
  assertCanJoinGroup,
  buildDuplicate,
  createVariantFromSource,
} from "../services/packageVariantService.js";
import {
  submitGroup,
  goLiveGroup,
  pauseGroup,
  resumeGroup,
  ReviewTransitionError,
} from "../services/packageReviewService.js";

// Approved, Live and Paused are frozen, so what customers see is exactly what the EM
// cleared. Live was added 2026-10-13: an edit to a Live package went straight
// to customers with no review. The vendor app already freezes Live packages
// (inventory_item.dart isEditable), so only the raw API path changes.
// Under Review stays editable: the vendor can keep working on a package that is
// waiting for review and resubmit it, which puts the revision back in front of
// the EM (see the Submitted transition). Draft and Action Required have always
// been editable. Admin step edits skip the lock — see updatePackageStep.
const LOCKED_FOR_EDIT = ["Approved", "Live", "Paused"];

const lockedEditResponse = (packageStatus) =>
  LOCKED_FOR_EDIT.includes(packageStatus)
    ? {
        status: "FAILED",
        message: `This package is "${packageStatus}" and cannot be edited right now.`,
        packageStatus,
      }
    : null;

// Commercial Engine fields a VENDOR may set (PRD §6.2). Everything else on
// Package.commercial (approved criticality, verified B2C, market benchmark,
// publication outcome) is EM/admin-only — /api/admin/commercial.
const VENDOR_COMMERCIAL_FIELDS = {
  vendorB2BPrice: (v) => v === null || (typeof v === "number" && v >= 0),
  vendorNormalB2CPrice: (v) => v === null || (typeof v === "number" && v >= 0),
  vendorFloorPrice: (v) => v === null || (typeof v === "number" && v >= 0),
  allowVendorSideNegotiation: (v) => typeof v === "boolean",
  vendorProposedCriticality: (v) => v === null || ["CRITICAL", "NON_CRITICAL"].includes(v),
  negotiationMode: (v) => ["NONE", "LIMITED", "CUSTOM"].includes(v),
  bookingModesSupported: (v) =>
    Array.isArray(v) && v.every((m) => ["ADVANCE_PAY_BOOK", "ZERO_PAY_BOOK", "ENQUIRE_QUOTE"].includes(m)),
};

// packageStatus is writable through the plain update endpoints only for soft
// delete and restore. Every other transition goes through the review service,
// so that a client cannot set "Live" directly and skip approval entirely.
const DIRECTLY_SETTABLE_STATUSES = ["Draft", "Deleted"];

const invalidStatusWriteResponse = (packageStatus) =>
  packageStatus !== undefined && !DIRECTLY_SETTABLE_STATUSES.includes(packageStatus)
    ? {
        status: "FAILED",
        message: `packageStatus "${packageStatus}" cannot be set directly — use the submit, approve or go-live endpoints.`,
      }
    : null;

const sendReviewError = (res, error, fallback) => {
  if (error instanceof ReviewTransitionError) {
    return res.status(error.statusCode).json({
      status: "FAILED",
      message: error.message,
      ...(error.details || {}),
    });
  }
  return res.status(500).json({ status: "ERROR", message: fallback, error: error.message });
};

// The shipped app submits by writing packageStatus "Under Review" through the
// update endpoints — it has no submit call of its own — so a status-only write
// of it is honoured as a submit rather than refused. It still goes through the
// review service, so validation, the Draft / Action Required precondition and
// the audit row all apply: this is another spelling of /submit, not a way past
// it. "Approved" and "Live" stay refused; those are the EM's to grant and the
// go-live endpoint's to publish.
const SUBMIT_STATUS = "Under Review";

const submitViaStatusWrite = async (res, groupFilter, by) => {
  try {
    const result = await submitGroup(groupFilter, { by });
    return res.status(200).json({
      status: "SUCCESS",
      message: "Package submitted successfully",
      packageStatus: result.to,
      count: result.matched,
    });
  } catch (error) {
    return sendReviewError(res, error, "Failed to submit package");
  }
};

/**
 * @desc Initialize a new package draft
 */
export const initializePackage = async (req, res) => {
  try {
    const {
      vendorId,
      vendorType,
      packageName,
      variantType,
      packageGroupId,
    } = req.body;

    if (!vendorId || !vendorType) {
      return res.status(400).json({
        status: "FAILED",
        message: "Missing required fields: vendorId, vendorType, or bookingType",
      });
    }

    if (typeof vendorId !== "string" || !vendorId.startsWith("VEN")) {
      return res.status(400).json({
        status: "FAILED",
        message: "Invalid vendorId format",
      });
    }

    const Model = getModelForVendor(vendorType);

    // A logical package can have multiple variants — each is its own document,
    // tied to its siblings by a shared packageGroupId.
    const resolvedName =
      packageName && packageName.trim() ? packageName.trim() : "Untitled Package";
    // The first variant of a package has historically defaulted to "Premium"
    // (the schema default, which the vendor app relies on). It is only a
    // display name — nothing downstream keys on it.
    const resolvedVariant =
      typeof variantType === "string" && variantType.trim()
        ? validateVariantName(variantType)
        : "Premium";

    // The client sends the group id it got back from the first variant so the
    // rest join that group. Reject a malformed one rather than quietly minting a
    // fresh id, which would split the group without any visible error.
    const hasClientGroupId = normalizeGroupId(packageGroupId) !== null;
    let resolvedGroupId = hasClientGroupId
      ? normalizeGroupId(packageGroupId)
      : generateISTId("PKG_GRP");

    // Joining an existing package: it must be this vendor's, of this vendor
    // type. Without this a client could file a variant into any other
    // vendor's package just by sending its group id.
    const groupFilter = hasClientGroupId ? await buildGroupFilter(resolvedGroupId) : null;
    if (groupFilter) {
      const anchor = await assertCanJoinGroup(groupFilter, { vendorId, vendorType });
      if (anchor?.packageGroupId) resolvedGroupId = normalizeGroupId(anchor.packageGroupId);
    }

    // `newGroup: true` is the current app starting a brand-new package: its
    // first variant has no group yet. Nothing may be reused for it — matching on
    // the name would hand back some other draft that happens to share it (every
    // package starts as "Package", and one made from a template keeps the
    // template's name), and the new package's variants would be filed into
    // that unrelated package, overwriting it.
    const startsNewGroup = !hasClientGroupId && req.body.newGroup === true;

    // Idempotency: reuse an existing draft for the SAME variant of this package.
    // Prefer the group id; fall back to the legacy name match only when the
    // client sent no group id and no newGroup flag (i.e. a client that
    // predates group ids).
    const existingDraft = startsNewGroup
      ? null
      : await Model.findOne(
        hasClientGroupId
          ? withinGroup(groupFilter, {
            packageStatus: "Draft",
            // Same match as the duplicate-name rule: a retry sending
            // "premium" reuses the "Premium" draft rather than hitting a 409.
            variantType: { $regex: `^\\s*${escapeRegex(resolvedVariant)}\\s*$`, $options: "i" },
          })
          : {
            vendorId: vendorId,
            packageStatus: "Draft",
            variantType: resolvedVariant,
            "step1_eventAndCrew.packageName": resolvedName,
          }
      );
    if (existingDraft) {
      return res.status(200).json({
        status: "SUCCESS",
        message: "Existing draft package retrieved",
        packageId: existingDraft._id,
        packageGroupId: normalizeGroupId(existingDraft.packageGroupId),
      });
    }

    // Two variants with the same name are indistinguishable to customers.
    if (groupFilter) await assertVariantNameAvailable(groupFilter, resolvedVariant);

    const newPackage = new Model({
      vendorId: vendorId,
      vendorType,
      packageStatus: "Draft",
      packageGroupId: resolvedGroupId,
      variantType: resolvedVariant,
      step1_eventAndCrew: {
        packageName: resolvedName,
        eventCategories: []
      }
    });

    await newPackage.save();

    return res.status(201).json({
      status: "SUCCESS",
      message: "Package initialized successfully",
      packageId: newPackage._id,
      packageGroupId: newPackage.packageGroupId,
    });
  } catch (error) {
    if (error instanceof VariantError) return sendVariantError(res, error);
    console.error("Initialize Package Error:", error);
    return res.status(500).json({
      status: "ERROR",
      message: "Failed to initialize package",
      error: error.message,
    });
  }
};

/**
 * @desc Get package by ID
 */
export const getPackageById = async (req, res) => {
  try {
    const { packageId } = req.params;
    const pkg = await Package.findById(packageId);

    if (!pkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    return res.status(200).json({ status: "SUCCESS", package: pkg });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch package", error: error.message });
  }
};

// Steps 1-4 are the package setup; 5-8 are the booking settings sections,
// which live at the top level rather than under a stepN_ key. Saving through a
// step also records it in completedSteps (unless the caller opts out), so the
// vendor can resume from wherever they left off.
const STEP_FIELDS = {
  1: "step1_eventAndCrew",
  2: "step2_productsAndPricing",
  3: "step3_policiesAndCharges",
  4: "step4_sampleMedia",
  5: "bookingSettings",
  6: "paymentMilestones",
  7: "availabilitySettings",
  8: "bookingCapacity",
  // Admin only — see updatePackageStep.
  9: "commercial",
};

/**
 * @desc Update a specific step of the package (Deep Merge)
 */
export const updatePackageStep = async (req, res) => {
  try {
    const { packageId, stepNumber } = req.params;
    const stepData = req.body;

    const basePkg = await Package.findById(packageId);
    if (!basePkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    // The admin edit-step route (adminPackageRoutes.js) sets req.isAdmin: the
    // admin may correct any package, whatever its review state.
    const locked = !req.isAdmin && lockedEditResponse(basePkg.packageStatus);
    if (locked) return res.status(409).json(locked);

    // Solve discriminator gotcha by using the subclass Model so subclass-specific fields like step2 are kept
    const Model = getModelForVendor(basePkg.vendorType);

    const updateField = STEP_FIELDS[stepNumber];
    if (!updateField) {
      return res.status(400).json({ status: "FAILED", message: "Invalid step number" });
    }

    // Step 9 (commercial) is the EM's pricing data: admin only. The editor
    // sends the whole stored block back, so only the editable keys are kept —
    // the review outcome, baseline and version are written by the review
    // itself, never by an edit. Vendors set their own values via
    // PUT /:packageId/commercial.
    const isCommercial = updateField === STEP_FIELDS[9];
    if (isCommercial) {
      if (!req.isAdmin) {
        return res.status(403).json({ status: "FAILED", message: "Commercial details are edited by Eventory" });
      }
      for (const key of Object.keys(stepData || {})) {
        if (!EDITABLE_PACKAGE_COMMERCIAL_KEYS.includes(key)) delete stepData[key];
      }
    }

    if (updateField === STEP_FIELDS[2]) upgradeLegacyDurationKeys(stepData);

    // Convert stepData into flat dot-notation updates to prevent full-object replacement
    const flatUpdates = {};
    Object.keys(stepData).forEach((key) => {
      flatUpdates[`${updateField}.${key}`] = stepData[key];
    });

    // `?markCompleted=false` persists the partially filled step without
    // recording progress — used by Save & Exit, where the vendor is only
    // stashing what they typed so far.
    const markCompleted = req.query.markCompleted !== "false";

    const update = {};
    if (Object.keys(flatUpdates).length > 0) update.$set = flatUpdates;
    if (markCompleted && !isCommercial) {
      update.$addToSet = { completedSteps: parseInt(stepNumber) };
    }

    if (Object.keys(update).length === 0) {
      return res.status(200).json({
        status: "SUCCESS",
        message: `Step ${stepNumber} unchanged`,
        package: basePkg,
      });
    }

    // Admin edits get the (select:false) commercial block back, so the admin
    // editor keeps it in step with what was saved.
    const query = Model.findByIdAndUpdate(packageId, update, {
      new: true,
      runValidators: true,
    });
    const updatedPackage = await (req.isAdmin ? query.select("+commercial") : query);

    if (!updatedPackage) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    return res.status(200).json({
      status: "SUCCESS",
      message: `Step ${stepNumber} updated successfully`,
      package: updatedPackage,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to update step", error: error.message });
  }
};

/**
 * @desc Update top-level package fields (e.g. variantType for rename).
 * Body: { variantType?: string }
 */
/**
 * @desc    Vendor's own commercial inputs for a package (PRD §6.2)
 * @route   PUT /api/packages/:packageId/commercial
 * Body: any of VENDOR_COMMERCIAL_FIELDS. Same edit lock as package content —
 * a change after approval goes back through review, which re-runs the
 * commercial review.
 */
export const updatePackageCommercial = async (req, res) => {
  try {
    const pkg = await Package.findById(req.params.packageId).select("packageStatus").lean();
    if (!pkg) return res.status(404).json({ status: "FAILED", message: "Package not found" });
    const locked = lockedEditResponse(pkg.packageStatus);
    if (locked) return res.status(409).json(locked);

    const set = {};
    for (const [key, valid] of Object.entries(VENDOR_COMMERCIAL_FIELDS)) {
      if (!(key in (req.body || {}))) continue;
      if (!valid(req.body[key])) {
        return res.status(400).json({ status: "FAILED", message: `Invalid value for ${key}` });
      }
      set[`commercial.${key}`] = req.body[key];
    }
    if (!Object.keys(set).length) {
      return res.status(400).json({ status: "FAILED", message: "No commercial fields provided" });
    }

    await Package.updateOne({ _id: pkg._id }, { $set: set });
    const updated = await Package.findById(pkg._id).select("commercial").lean();
    const c = updated.commercial || {};
    return res.status(200).json({
      status: "SUCCESS",
      commercial: Object.fromEntries(Object.keys(VENDOR_COMMERCIAL_FIELDS).map((k) => [k, c[k] ?? null])),
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to update package commercials", error: error.message });
  }
};

export const updatePackage = async (req, res) => {
  try {
    const { packageId } = req.params;

    // Whitelist the top-level fields that may be updated this way.
    // packageStatus covers soft delete ("Deleted") and restore ("Draft");
    // the schema enum rejects anything else via runValidators below.
    const allowedFields = ["variantType", "packageStatus"];
    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        status: "FAILED",
        message: "No updatable fields provided",
      });
    }

    const basePkg = await Package.findById(packageId);
    if (!basePkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    // Rename: only the display name changes — _id and packageGroupId stay, so
    // carts, checkout lines and bookings that reference this variant are
    // untouched, and bookings keep the name frozen in their packageSnapshot.
    if (updates.variantType !== undefined) {
      updates.variantType = validateVariantName(updates.variantType);
    }
    // A rename, or a restore out of Deleted, must not leave two live variants
    // of the package sharing a name.
    const restoring = updates.packageStatus === "Draft" && basePkg.packageStatus === "Deleted";
    if (updates.variantType !== undefined || restoring) {
      const groupFilter = await buildGroupFilterFromPackageId(packageId);
      await assertVariantNameAvailable(
        groupFilter,
        updates.variantType ?? basePkg.variantType,
        { excludeId: basePkg._id }
      );
    }

    // Submitting is a whole-group decision, so a variant id resolves to its
    // group here exactly as it does in submitPackage.
    if (updates.packageStatus === SUBMIT_STATUS && Object.keys(updates).length === 1) {
      const groupFilter = await buildGroupFilterFromPackageId(packageId);
      if (!groupFilter) {
        return res.status(404).json({ status: "FAILED", message: "Package not found" });
      }
      return submitViaStatusWrite(res, groupFilter, req.body?.submittedBy);
    }

    const badStatus = invalidStatusWriteResponse(updates.packageStatus);
    if (badStatus) return res.status(400).json(badStatus);

    // A soft delete or restore stays allowed whatever the review state; only
    // edits to the package's own content are locked during review.
    const editsContent = Object.keys(updates).some((f) => f !== "packageStatus");
    const locked = editsContent && lockedEditResponse(basePkg.packageStatus);
    if (locked) return res.status(409).json(locked);

    // Use the subclass model so discriminator-specific fields are preserved.
    const Model = getModelForVendor(basePkg.vendorType);
    const updatedPackage = await Model.findByIdAndUpdate(
      packageId,
      { $set: updates },
      { new: true, runValidators: true }
    );

    return res.status(200).json({
      status: "SUCCESS",
      message: "Package updated successfully",
      package: updatedPackage,
    });
  } catch (error) {
    if (error instanceof VariantError) return sendVariantError(res, error);
    return res.status(500).json({ status: "ERROR", message: "Failed to update package", error: error.message });
  }
};

// Action-needed states take priority so a group needing fixes is counted under
// Submitted rather than staying hidden under Live. Mirrors InventoryBloc._statusRank.
const STATUS_PROGRESS = [
  "Action Required",
  "Under Review",
  "Approved",
  "Live",
  "Paused",
  "Draft",
  "Deleted",
];

// Which Inventory tab each status is filed under. Soft-deleted packages sit at
// the bottom of Drafts rather than in a tab of their own.
const STATUS_TAB = {
  Live: "live",
  Paused: "paused",
  Approved: "submitted",
  "Under Review": "submitted",
  "Action Required": "submitted",
  Draft: "drafts",
  Deleted: "drafts",
};

/**
 * @desc Per-tab card counts for one vendor, counted per logical package rather
 * than per variant so they match the cards actually rendered.
 */
const getVendorPackageCounts = async (vendorId) => {
  const groups = await Package.aggregate([
    { $match: { vendorId } },
    {
      $group: {
        _id: { $ifNull: ["$packageGroupId", { $toString: "$_id" }] },
        statuses: { $addToSet: "$packageStatus" },
      },
    },
  ]);

  const byStatus = Object.fromEntries(STATUS_PROGRESS.map((s) => [s, 0]));
  const tabs = { drafts: 0, live: 0, paused: 0, submitted: 0 };

  for (const group of groups) {
    const status =
      STATUS_PROGRESS.find((s) => group.statuses.includes(s)) || "Draft";
    byStatus[status] += 1;
    tabs[STATUS_TAB[status]] += 1;
  }

  return { byStatus, tabs };
};

/**
 * @desc Get all packages for a vendor
 */
export const getVendorPackages = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { status, packageGroupId } = req.query;

    const query = { vendorId: vendorId };
    if (status) query.packageStatus = status;
    if (packageGroupId) {
      Object.assign(query, await buildGroupFilter(packageGroupId));
    }

    const packages = await Package.find(query).sort({ createdAt: -1 });

    // Counts are deliberately unfiltered by `status`: they drive the Drafts /
    // Live / Submitted tab badges, which have to stay correct while the list
    // itself is showing a single tab.
    const counts = await getVendorPackageCounts(vendorId);

    return res.status(200).json({
      status: "SUCCESS",
      count: packages.length,
      counts,
      packages,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch vendor packages", error: error.message });
  }
};

/**
 * @desc Get every variant of one logical package, oldest first.
 */
export const getPackageGroup = async (req, res) => {
  try {
    const { packageGroupId } = req.params;

    if (!packageGroupId || !String(packageGroupId).trim()) {
      return res.status(400).json({
        status: "FAILED",
        message: `Invalid packageGroupId: ${packageGroupId}`,
      });
    }

    const packages = await Package.find(
      await buildGroupFilter(packageGroupId)
    ).sort({ createdAt: 1 });

    if (packages.length === 0) {
      return res.status(404).json({ status: "FAILED", message: "Package group not found" });
    }

    return res.status(200).json({
      status: "SUCCESS",
      count: packages.length,
      packageGroupId,
      packages,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to fetch package group", error: error.message });
  }
};

/**
 * @desc Rename a logical package across all of its variants in one write.
 */
export const updatePackageGroup = async (req, res) => {
  try {
    const { packageGroupId } = req.params;
    const { packageName, packageStatus, step, data } = req.body;

    if (!packageGroupId || !String(packageGroupId).trim()) {
      return res.status(400).json({
        status: "FAILED",
        message: `Invalid packageGroupId: ${packageGroupId}`,
      });
    }

    const groupFilter = await buildGroupFilter(packageGroupId);

    // A status-only write of "Under Review" is the shipped app submitting.
    // Combined with a rename or a step write it is not, so that falls through
    // to the guard below rather than silently submitting alongside an edit.
    if (
      packageStatus === SUBMIT_STATUS &&
      packageName === undefined &&
      step === undefined
    ) {
      return submitViaStatusWrite(res, groupFilter, req.body?.submittedBy);
    }

    const badStatus = invalidStatusWriteResponse(packageStatus);
    if (badStatus) return res.status(400).json(badStatus);

    // A rename or a step write is a content edit; a status-only call (soft
    // delete / restore) stays allowed whatever the review state.
    if (packageName !== undefined || step !== undefined) {
      const locked = await Package.findOne({
        ...groupFilter,
        packageStatus: { $in: LOCKED_FOR_EDIT },
      })
        .select("packageStatus")
        .lean();
      if (locked) return res.status(409).json(lockedEditResponse(locked.packageStatus));
    }

    const set = {};

    if (packageName !== undefined) {
      if (typeof packageName !== "string" || !packageName.trim()) {
        return res.status(400).json({
          status: "FAILED",
          message: "packageName must be a non-empty string",
        });
      }
      set["step1_eventAndCrew.packageName"] = packageName.trim();
    }

    // Soft delete and restore are a status change across the whole group.
    if (packageStatus !== undefined) {
      set.packageStatus = packageStatus;
    }

    // Restoring brings soft-deleted variants back; refuse if that would leave
    // two of them sharing a name (one was recreated after the other was deleted).
    if (packageStatus === "Draft") {
      const docs = await Package.find(groupFilter).select("variantType").lean();
      const seen = new Map();
      for (const doc of docs) {
        const key = String(doc.variantType ?? "").trim().toLowerCase();
        if (seen.has(key)) {
          return res.status(409).json({
            status: "FAILED",
            message: `Restoring would leave two variants named "${doc.variantType}" — rename one first`,
            conflictingVariantIds: [seen.get(key), doc._id],
          });
        }
        seen.set(key, doc._id);
      }
    }

    const update = {};

    // Booking settings (steps 5-8) belong to the logical package, so they are
    // written to every variant at once rather than one call per variant.
    if (step !== undefined) {
      const field = STEP_FIELDS[step];
      // Commercial (step 9) is admin-only edit-step, never a vendor group write.
      if (!field || field === STEP_FIELDS[9]) {
        return res.status(400).json({ status: "FAILED", message: "Invalid step number" });
      }
      if (data && typeof data === "object" && !Array.isArray(data)) {
        if (field === STEP_FIELDS[2]) upgradeLegacyDurationKeys(data);
        Object.keys(data).forEach((key) => {
          set[`${field}.${key}`] = data[key];
        });
      }
      update.$addToSet = { completedSteps: parseInt(step) };
    }

    if (Object.keys(set).length === 0 && !update.$addToSet) {
      return res.status(400).json({
        status: "FAILED",
        message: "No updatable fields provided",
      });
    }
    if (Object.keys(set).length > 0) update.$set = set;

    // Safe through the base model: every path touched here is on the base
    // schema, and $set never strips discriminator fields.
    const result = await Package.updateMany(groupFilter, update, {
      runValidators: true,
    });

    if (result.matchedCount === 0) {
      return res.status(404).json({ status: "FAILED", message: "Package group not found" });
    }

    return res.status(200).json({
      status: "SUCCESS",
      message: "Package group updated",
      matched: result.matchedCount,
      modified: result.modifiedCount,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to update package group", error: error.message });
  }
};

/**
 * @desc Submit a package for EM review — the whole group.
 *
 * A review decision applies to the logical package, so submitting has to as
 * well: submitting one variant would leave its siblings unreviewed and let the
 * EM approve half a package.
 */
export const submitPackageGroup = async (req, res) => {
  try {
    const { packageGroupId } = req.params;

    if (!packageGroupId || !String(packageGroupId).trim()) {
      return res.status(400).json({
        status: "FAILED",
        message: `Invalid packageGroupId: ${packageGroupId}`,
      });
    }

    const groupFilter = await buildGroupFilter(packageGroupId);
    const result = await submitGroup(groupFilter, {
      by: req.body?.submittedBy,
    });
    notifyPackageGroup("package.submitted", groupFilter, {
      resolveActions: ["package.changesNeeded", "package.documentsRequired"],
    });

    return res.status(200).json({
      status: "SUCCESS",
      message: "Package submitted successfully",
      packageStatus: result.to,
      count: result.matched,
    });
  } catch (error) {
    return sendReviewError(res, error, "Failed to submit package");
  }
};

/**
 * @desc Submit by variant id. Kept because the shipped app has no group-level
 * submit call — it resolves the id to its group and submits the whole package.
 */
export const submitPackage = async (req, res) => {
  try {
    const { packageId } = req.params;

    const groupFilter = await buildGroupFilterFromPackageId(packageId);
    if (!groupFilter) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    const result = await submitGroup(groupFilter, { by: req.body?.submittedBy });
    notifyPackageGroup("package.submitted", groupFilter, {
      resolveActions: ["package.changesNeeded", "package.documentsRequired"],
    });

    return res.status(200).json({
      status: "SUCCESS",
      message: "Package submitted successfully",
      packageStatus: result.to,
      count: result.matched,
    });
  } catch (error) {
    return sendReviewError(res, error, "Failed to submit package");
  }
};

/**
 * @desc Vendor publishes an approved package. The EM's approval only clears a
 * package for sale — this is the vendor pressing Go Live.
 */
export const goLivePackageGroup = async (req, res) => {
  try {
    const { packageGroupId } = req.params;

    if (!packageGroupId || !String(packageGroupId).trim()) {
      return res.status(400).json({
        status: "FAILED",
        message: `Invalid packageGroupId: ${packageGroupId}`,
      });
    }

    const groupFilter = await buildGroupFilter(packageGroupId);
    const result = await goLiveGroup(groupFilter, {
      by: req.body?.publishedBy,
    });
    notifyPackageGroup("package.live", groupFilter, { resolveActions: ["package.approved"] });

    return res.status(200).json({
      status: "SUCCESS",
      message: "Package is now live",
      packageStatus: result.to,
      count: result.matched,
    });
  } catch (error) {
    return sendReviewError(res, error, "Failed to publish package");
  }
};

const buildVisibilityHandler = (run, successMessage, failureMessage) => async (req, res) => {
  try {
    const { packageGroupId } = req.params;

    if (!packageGroupId || !String(packageGroupId).trim()) {
      return res.status(400).json({
        status: "FAILED",
        message: `Invalid packageGroupId: ${packageGroupId}`,
      });
    }

    const result = await run(await buildGroupFilter(packageGroupId), {
      by: req.body?.updatedBy,
    });

    return res.status(200).json({
      status: "SUCCESS",
      message: successMessage,
      packageStatus: result.to,
      count: result.matched,
    });
  } catch (error) {
    return sendReviewError(res, error, failureMessage);
  }
};

/**
 * @desc Vendor pauses a live package: it leaves the marketplace but stays
 * approved, and can be resumed without another review.
 */
export const pausePackageGroup = buildVisibilityHandler(
  pauseGroup,
  "Package is now paused",
  "Failed to pause package"
);

/** @desc Vendor puts a paused package back on the marketplace. */
export const resumePackageGroup = buildVisibilityHandler(
  resumeGroup,
  "Package is live again",
  "Failed to resume package"
);

/**
 * @desc Permanently delete ONE variant. Irreversible.
 * Deleting a whole package is hardDeletePackage — this strands the siblings.
 */
export const hardDeleteVariant = async (req, res) => {
  try {
    const { packageId } = req.params;
    const deleted = await Package.findByIdAndDelete(packageId);

    if (!deleted) {
      return res.status(404).json({ status: "FAILED", message: "Variant not found" });
    }

    return res.status(200).json({ status: "SUCCESS", message: "Variant permanently deleted" });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to permanently delete variant", error: error.message });
  }
};

/**
 * @desc Permanently delete a whole package — every variant in the group.
 * Irreversible.
 */
export const hardDeletePackage = async (req, res) => {
  try {
    const { packageGroupId } = req.params;

    if (!packageGroupId || !String(packageGroupId).trim()) {
      return res.status(400).json({
        status: "FAILED",
        message: `Invalid packageGroupId: ${packageGroupId}`,
      });
    }

    const { deletedCount } = await Package.deleteMany(
      await buildGroupFilter(packageGroupId)
    );

    if (deletedCount === 0) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    return res.status(200).json({
      status: "SUCCESS",
      message: "Package permanently deleted",
      count: deletedCount,
    });
  } catch (error) {
    return res.status(500).json({
      status: "ERROR",
      message: "Failed to permanently delete package",
      error: error.message,
    });
  }
};

/**
 * @desc Soft delete a package
 */
export const deletePackage = async (req, res) => {
  try {
    const { packageId } = req.params;
    const updatedPackage = await Package.findByIdAndUpdate(
      packageId,
      { packageStatus: "Deleted" },
      { new: true }
    );

    if (!updatedPackage) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    contextFromPackage(updatedPackage)
      .then((ctx) => notifyVendor("package.trashed", ctx))
      .catch((err) => console.error("[deletePackage] notify failed:", err.message));

    return res.status(200).json({ status: "SUCCESS", message: "Package marked as deleted" });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to delete package", error: error.message });
  }
};

const copyName = (name) => `${name || "Untitled Package"} (Copy)`;

// buildDuplicate now lives in packageVariantService (shared with the admin
// variant endpoints); re-exported so existing imports from here keep working.
export { buildDuplicate };

/**
 * @desc Duplicate a package — every variant of it.
 *
 * A package is the group, not the document, so this resolves the given id to its
 * group and copies every sibling into ONE new group. Copying documents one at a
 * time would split a three-variant package into three unrelated packages.
 */
export const duplicatePackage = async (req, res) => {
  try {
    const { packageId } = req.params;
    const originalPkg = await Package.findById(packageId).lean();

    if (!originalPkg) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    // Documents predating packageGroupId have no siblings to find — copy the
    // one document rather than failing the whole request.
    // buildGroupFilter, not a raw { packageGroupId } match: on a legacy
    // ObjectId group the raw match found nothing and variants[0] threw.
    const variants = originalPkg.packageGroupId
      ? await Package.find(await buildGroupFilter(originalPkg.packageGroupId))
          .sort({ createdAt: 1 })
          .lean()
      : [originalPkg];

    const newGroupId = generateISTId("PKG_GRP");
    const name = copyName(variants[0].step1_eventAndCrew?.packageName);

    const created = [];
    try {
      for (const variant of variants) {
        const Model = getModelForVendor(variant.vendorType);
        const doc = new Model(
          buildDuplicate(variant, { packageGroupId: newGroupId, packageName: name })
        );
        await doc.save();
        created.push(doc._id);
      }
    } catch (error) {
      // No transaction across the writes — undo the partial copy. Safe to delete
      // by the new group id: it was minted here and holds nothing else.
      await Package.deleteMany({ packageGroupId: newGroupId });
      throw error;
    }

    return res.status(201).json({
      status: "SUCCESS",
      message: "Package duplicated",
      packageId: created[0],
      packageGroupId: newGroupId,
      count: created.length,
      packageIds: created,
    });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: "Failed to duplicate package", error: error.message });
  }
};

/**
 * @desc Duplicate one variant into the package it already belongs to: the copy
 * keeps the source's packageGroupId and name, and takes variantType from body.
 */
export const duplicateVariant = async (req, res) => {
  try {
    const { packageId } = req.params;
    const newVariant = validateVariantName(req.body?.variantType);

    const source = await Package.findById(packageId).lean();
    if (!source) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }

    // Legacy-safe and case-insensitive: "premium" clashes with "Premium".
    const groupFilter = source.packageGroupId
      ? await buildGroupFilter(source.packageGroupId)
      : { _id: source._id };
    await assertVariantNameAvailable(groupFilter, newVariant);

    const duplicatedVariant = await createVariantFromSource(source, newVariant);

    return res.status(201).json({
      status: "SUCCESS",
      message: "Variant duplicated",
      packageId: duplicatedVariant._id,
      packageGroupId: duplicatedVariant.packageGroupId,
      variantType: duplicatedVariant.variantType,
    });
  } catch (error) {
    if (error instanceof VariantError) return sendVariantError(res, error);
    return res.status(500).json({
      status: "ERROR",
      message: "Failed to duplicate variant",
      error: error.message,
    });
  }
};

// --- Nested CRUD for Step 2 Sub-Items ---

/**
 * @desc Add a nested item (generic)
 * Expected body: { arrayName: "menus", item: { ... } }
 */
export const addNestedItem = async (req, res) => {
  try {
    const { packageId } = req.params;
    const { arrayName, item } = req.body;

    const current = await Package.findById(packageId).select("packageStatus").lean();
    if (!current) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }
    const locked = lockedEditResponse(current.packageStatus);
    if (locked) return res.status(409).json(locked);

    upgradeLegacyDurationKeys(item);
    const updatePath = `step2_productsAndPricing.${arrayName}`;
    const updatedPackage = await Package.findByIdAndUpdate(
      packageId,
      { $push: { [updatePath]: item } },
      { new: true, runValidators: true }
    );

    return res.status(200).json({ status: "SUCCESS", package: updatedPackage });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", error: error.message });
  }
};

/**
 * @desc Update a nested item (generic)
 * Expected body: { arrayName: "menus", itemId: "...", updates: { ... } }
 */
export const updateNestedItem = async (req, res) => {
  try {
    const { packageId } = req.params;
    const { arrayName, itemId, updates } = req.body;

    const pkg = await Package.findById(packageId);
    if (!pkg) return res.status(404).json({ message: "Package not found" });

    const locked = lockedEditResponse(pkg.packageStatus);
    if (locked) return res.status(409).json(locked);

    const array = pkg.step2_productsAndPricing[arrayName];
    const subItem = array.id(itemId);
    if (!subItem) return res.status(404).json({ message: "Item not found" });

    Object.assign(subItem, upgradeLegacyDurationKeys(updates));
    await pkg.save();

    return res.status(200).json({ status: "SUCCESS", package: pkg });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", error: error.message });
  }
};

/**
 * @desc Remove a nested item (generic)
 * Expected body: { arrayName: "menus", itemId: "..." }
 */
export const removeNestedItem = async (req, res) => {
  try {
    const { packageId } = req.params;
    const { arrayName, itemId } = req.body;

    const current = await Package.findById(packageId).select("packageStatus").lean();
    if (!current) {
      return res.status(404).json({ status: "FAILED", message: "Package not found" });
    }
    const locked = lockedEditResponse(current.packageStatus);
    if (locked) return res.status(409).json(locked);

    const updatePath = `step2_productsAndPricing.${arrayName}`;
    const updatedPackage = await Package.findByIdAndUpdate(
      packageId,
      { $pull: { [updatePath]: { _id: itemId } } },
      { new: true }
    );

    return res.status(200).json({ status: "SUCCESS", package: updatedPackage });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", error: error.message });
  }
};
