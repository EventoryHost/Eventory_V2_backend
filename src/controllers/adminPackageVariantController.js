import Package from "../models/Package.js";
import { getModelForVendor } from "../utils/modelRegistry.js";
import { buildGroupFilter } from "../utils/packageGroup.js";
import { escapeRegex } from "../utils/escapeRegex.js";
import { buildDuplicate } from "./packageController.js";

/**
 * Admin variant management. Admins are not vendors, so the vendor variant
 * routes (which go through requireVendor) reject them; these mirror what the
 * vendor app does — add a variant, rename a variant, rename the package — with
 * no review lock, since admin keeps full control over the data.
 */

const cleanName = (value) => (typeof value === "string" ? value.trim() : "");

const nameTaken = (groupFilter, variantType, excludeId) =>
  Package.exists({
    ...groupFilter,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    variantType: { $regex: `^${escapeRegex(variantType)}$`, $options: "i" },
    packageStatus: { $ne: "Deleted" },
  });

// Legacy groups match by _id list; new siblings need a real String group id,
// so write it back onto the group before adding to it.
const resolveGroup = async (rawGroupId) => {
  const filter = await buildGroupFilter(rawGroupId);
  const sibling = await Package.findOne(filter).lean();
  if (!sibling) return null;
  const groupId = String(sibling.packageGroupId || rawGroupId);
  if (filter._id) {
    await Package.collection.updateMany(filter, { $set: { packageGroupId: groupId } });
  }
  return { filter: { packageGroupId: groupId }, groupId, sibling };
};

// PUT /api/admin/packages/:packageId/variant-name  { variantType }
export const adminRenameVariant = async (req, res) => {
  try {
    const variantType = cleanName(req.body?.variantType);
    if (!variantType) {
      return res.status(400).json({ success: false, message: "Variant name is required" });
    }

    const pkg = await Package.findById(req.params.packageId).select("packageGroupId variantType").lean();
    if (!pkg) return res.status(404).json({ success: false, message: "Package not found" });

    if (pkg.packageGroupId) {
      const groupFilter = await buildGroupFilter(pkg.packageGroupId);
      if (await nameTaken(groupFilter, variantType, pkg._id)) {
        return res.status(409).json({
          success: false,
          message: `Variant "${variantType}" already exists in this package`,
        });
      }
    }

    await Package.updateOne({ _id: pkg._id }, { $set: { variantType } });
    return res.status(200).json({ success: true, data: { _id: pkg._id, variantType } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /api/admin/packages/group/:packageGroupId/variants  { variantType, copyFromPackageId? }
export const adminAddVariant = async (req, res) => {
  try {
    const variantType = cleanName(req.body?.variantType);
    if (!variantType) {
      return res.status(400).json({ success: false, message: "Variant name is required" });
    }

    const group = await resolveGroup(req.params.packageGroupId);
    if (!group) return res.status(404).json({ success: false, message: "Package not found" });

    if (await nameTaken(group.filter, variantType)) {
      return res.status(409).json({
        success: false,
        message: `Variant "${variantType}" already exists in this package`,
      });
    }

    const { copyFromPackageId } = req.body || {};
    let doc;
    if (copyFromPackageId) {
      const source = await Package.findOne({ ...group.filter, _id: copyFromPackageId }).lean();
      if (!source) {
        return res.status(404).json({ success: false, message: "Variant to copy from not found in this package" });
      }
      const Model = getModelForVendor(source.vendorType);
      doc = new Model(buildDuplicate(source, { packageGroupId: group.groupId, variantType }));
    } else {
      const { sibling } = group;
      const Model = getModelForVendor(sibling.vendorType);
      doc = new Model({
        vendorId: sibling.vendorId,
        vendorType: sibling.vendorType,
        packageStatus: "Draft",
        packageGroupId: group.groupId,
        variantType,
        step1_eventAndCrew: {
          packageName: sibling.step1_eventAndCrew?.packageName || "Untitled Package",
          eventCategories: [],
        },
      });
    }
    await doc.save();

    return res.status(201).json({
      success: true,
      data: { _id: doc._id, packageGroupId: group.groupId, variantType: doc.variantType },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /api/admin/packages/group/:packageGroupId/name  { packageName }
export const adminRenamePackageGroup = async (req, res) => {
  try {
    const packageName = cleanName(req.body?.packageName);
    if (!packageName) {
      return res.status(400).json({ success: false, message: "Package name is required" });
    }
    const filter = await buildGroupFilter(req.params.packageGroupId);
    const result = await Package.updateMany(filter, {
      $set: { "step1_eventAndCrew.packageName": packageName },
    });
    if (!result.matchedCount) {
      return res.status(404).json({ success: false, message: "Package not found" });
    }
    return res.status(200).json({ success: true, data: { packageName, updated: result.modifiedCount } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
