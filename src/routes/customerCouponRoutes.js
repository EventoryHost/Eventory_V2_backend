import express from "express";
import { getActiveCustomerCoupons } from "../controllers/couponController.js";

const router = express.Router();

router.get("/", getActiveCustomerCoupons);

export default router;
