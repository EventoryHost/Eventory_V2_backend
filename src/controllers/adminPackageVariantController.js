import Package from "../models/Package.js";
import { buildGroupFilter } from "../utils/packageGroup.js";

/**
 * Admin: rename a logical package across all of its variants.
 *
 * Adding and renaming individual variants is served by adminPackageController
 * (addVariant / renameVariant), which share the vendor-ownership, unique-name
 * and legacy-group checks in services/packageVariantService.js.
 */

const cleanName = (value) => (typeof value === "string" ? value.trim() : "");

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
