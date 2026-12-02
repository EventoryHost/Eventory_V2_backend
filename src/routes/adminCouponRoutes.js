import express from "express";
import {
  getAllCoupons,
  createCoupon,
  updateCoupon,
  toggleCouponActive,
  deleteCoupon,
} from "../controllers/couponController.js";

const router = express.Router();

router.get("/", getAllCoupons);
router.post("/", createCoupon);
router.put("/:couponId", updateCoupon);
router.patch("/:couponId/toggle", toggleCouponActive);
router.delete("/:couponId", deleteCoupon);

export default router;
