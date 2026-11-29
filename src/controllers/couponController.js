import Coupon from "../models/Coupon.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Pure helper: checks whether a coupon is currently valid for a given subtotal
 * and returns { valid, reason, discountAmount }.
 */
export const evaluateCoupon = (coupon, subtotal = 0, now = new Date()) => {
  if (!coupon) {
    return { valid: false, reason: "Coupon not found", discountAmount: 0 };
  }
  if (!coupon.isActive) {
    return { valid: false, reason: "This coupon is currently inactive", discountAmount: 0 };
  }
  if (coupon.validFrom && new Date(coupon.validFrom) > now) {
    return { valid: false, reason: "This coupon is not active yet", discountAmount: 0 };
  }
  if (coupon.validUntil && new Date(coupon.validUntil) < now) {
    return { valid: false, reason: "This coupon has expired", discountAmount: 0 };
  }
  if (coupon.usageLimit != null && (coupon.usedCount || 0) >= coupon.usageLimit) {
    return { valid: false, reason: "This coupon has reached its usage limit", discountAmount: 0 };
  }
  const orderAmount = Math.max(0, Number(subtotal) || 0);
  if (coupon.minOrderAmount && orderAmount < coupon.minOrderAmount) {
    return {
      valid: false,
      reason: `Minimum order amount of ₹${coupon.minOrderAmount} required`,
      discountAmount: 0,
    };
  }

  let discount = 0;
  if (coupon.discountType === "percentage") {
    discount = round2((orderAmount * (Number(coupon.discountValue) || 0)) / 100);
    if (coupon.maxDiscountAmount != null && coupon.maxDiscountAmount >= 0) {
      discount = Math.min(discount, Number(coupon.maxDiscountAmount));
    }
  } else {
    discount = round2(Number(coupon.discountValue) || 0);
  }

  discount = round2(Math.min(orderAmount, Math.max(0, discount)));
  return { valid: true, reason: null, discountAmount: discount };
};

// GET /api/admin/coupons
export const getAllCoupons = async (req, res) => {
  try {
    const { search, active } = req.query;
    const query = {};
    if (active === "true") query.isActive = true;
    else if (active === "false") query.isActive = false;

    if (search && String(search).trim()) {
      const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      query.$or = [{ code: rx }, { title: rx }, { description: rx }, { team: rx }];
    }

    const coupons = await Coupon.find(query).sort({ createdAt: -1 }).lean();
    return res.status(200).json({ success: true, data: coupons });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /api/admin/coupons
export const createCoupon = async (req, res) => {
  try {
    const {
      code,
      title,
      description,
      team,
      discountType = "percentage",
      discountValue,
      maxDiscountAmount,
      minOrderAmount,
      applicableTo = "total_amount",
      isActive = true,
      validFrom,
      validUntil,
      usageLimit,
    } = req.body;

    if (!code || !String(code).trim()) {
      return res.status(400).json({ success: false, message: "Coupon code is required" });
    }
    const numVal = Number(discountValue);
    if (!Number.isFinite(numVal) || numVal < 0) {
      return res.status(400).json({ success: false, message: "Valid discountValue is required" });
    }
    if (discountType === "percentage" && numVal > 100) {
      return res.status(400).json({ success: false, message: "Percentage discount cannot exceed 100%" });
    }

    const normalizedCode = String(code).trim().toUpperCase();
    const existing = await Coupon.findOne({ code: normalizedCode }).lean();
    if (existing) {
      return res.status(409).json({ success: false, message: `Coupon code "${normalizedCode}" already exists` });
    }

    const coupon = await Coupon.create({
      code: normalizedCode,
      title: title ? String(title).trim() : "",
      description: description ? String(description).trim() : "",
      team: team ? String(team).trim() : "GENERAL",
      discountType,
      discountValue: numVal,
      maxDiscountAmount: maxDiscountAmount != null && maxDiscountAmount !== "" ? Number(maxDiscountAmount) : null,
      minOrderAmount: minOrderAmount != null && minOrderAmount !== "" ? Number(minOrderAmount) : 0,
      applicableTo,
      isActive: Boolean(isActive),
      validFrom: validFrom ? new Date(validFrom) : null,
      validUntil: validUntil ? new Date(validUntil) : null,
      usageLimit: usageLimit != null && usageLimit !== "" ? Number(usageLimit) : null,
    });

    return res.status(201).json({ success: true, data: coupon });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /api/admin/coupons/:couponId
export const updateCoupon = async (req, res) => {
  try {
    const { couponId } = req.params;
    const coupon = await Coupon.findById(couponId);
    if (!coupon) {
      return res.status(404).json({ success: false, message: "Coupon not found" });
    }

    const {
      code,
      title,
      description,
      team,
      discountType,
      discountValue,
      maxDiscountAmount,
      minOrderAmount,
      applicableTo,
      isActive,
      validFrom,
      validUntil,
      usageLimit,
    } = req.body;

    if (code !== undefined && String(code).trim()) {
      const normalized = String(code).trim().toUpperCase();
      if (normalized !== coupon.code) {
        const dup = await Coupon.findOne({ code: normalized, _id: { $ne: coupon._id } }).lean();
        if (dup) {
          return res.status(409).json({ success: false, message: `Coupon code "${normalized}" already exists` });
        }
        coupon.code = normalized;
      }
    }
    if (title !== undefined) coupon.title = String(title).trim();
    if (description !== undefined) coupon.description = String(description).trim();
    if (team !== undefined) coupon.team = String(team).trim();
    if (discountType !== undefined) coupon.discountType = discountType;
    if (discountValue !== undefined) {
      const numVal = Number(discountValue);
      if (!Number.isFinite(numVal) || numVal < 0) {
        return res.status(400).json({ success: false, message: "Valid discountValue is required" });
      }
      if (coupon.discountType === "percentage" && numVal > 100) {
        return res.status(400).json({ success: false, message: "Percentage discount cannot exceed 100%" });
      }
      coupon.discountValue = numVal;
    }
    if (maxDiscountAmount !== undefined) {
      coupon.maxDiscountAmount = maxDiscountAmount != null && maxDiscountAmount !== "" ? Number(maxDiscountAmount) : null;
    }
    if (minOrderAmount !== undefined) {
      coupon.minOrderAmount = minOrderAmount != null && minOrderAmount !== "" ? Number(minOrderAmount) : 0;
    }
    if (applicableTo !== undefined) coupon.applicableTo = applicableTo;
    if (isActive !== undefined) coupon.isActive = Boolean(isActive);
    if (validFrom !== undefined) coupon.validFrom = validFrom ? new Date(validFrom) : null;
    if (validUntil !== undefined) coupon.validUntil = validUntil ? new Date(validUntil) : null;
    if (usageLimit !== undefined) {
      coupon.usageLimit = usageLimit != null && usageLimit !== "" ? Number(usageLimit) : null;
    }

    await coupon.save();
    return res.status(200).json({ success: true, data: coupon });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH /api/admin/coupons/:couponId/toggle
export const toggleCouponActive = async (req, res) => {
  try {
    const coupon = await Coupon.findById(req.params.couponId);
    if (!coupon) {
      return res.status(404).json({ success: false, message: "Coupon not found" });
    }
    coupon.isActive = !coupon.isActive;
    await coupon.save();
    return res.status(200).json({ success: true, data: coupon });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// DELETE /api/admin/coupons/:couponId
export const deleteCoupon = async (req, res) => {
  try {
    const deleted = await Coupon.findByIdAndDelete(req.params.couponId).lean();
    if (!deleted) {
      return res.status(404).json({ success: false, message: "Coupon not found" });
    }
    return res.status(200).json({ success: true, message: "Coupon deleted" });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/customer/coupons
export const getActiveCustomerCoupons = async (_req, res) => {
  try {
    const now = new Date();
    const coupons = await Coupon.find({
      isActive: true,
      $and: [
        { $or: [{ validFrom: null }, { validFrom: { $lte: now } }] },
        { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] },
      ],
    })
      .select("code title description discountType discountValue maxDiscountAmount minOrderAmount applicableTo validUntil")
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({ status: "SUCCESS", data: coupons });
  } catch (error) {
    return res.status(500).json({ status: "ERROR", message: error.message });
  }
};
