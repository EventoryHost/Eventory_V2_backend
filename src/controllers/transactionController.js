import Booking from "../models/Booking.js";
import Vendor from "../models/Vendor.js";
import {
  DEFAULT_EARNINGS_PERIOD,
  EARNINGS_PERIODS,
  getUpcomingPayments,
  getVendorEarnings,
} from "../services/vendorEarningsService.js";

const resolvePeriod = (period) =>
  EARNINGS_PERIODS.includes(period) ? period : DEFAULT_EARNINGS_PERIOD;

const vendorExists = (vendorId) => Vendor.exists({ id: vendorId });

const serverError = (res, message, error) => {
  console.error(`${message}:`, error);
  return res.status(500).json({ status: "ERROR", message, error: error.message });
};

/**
 * @route GET /api/transactions/vendor/:vendorId/earnings?period=1M
 */
export const getEarningsOverview = async (req, res) => {
  try {
    const { vendorId } = req.params;
    if (!(await vendorExists(vendorId))) {
      return res.status(404).json({ status: "FAILED", message: "Vendor not found" });
    }
    const earnings = await getVendorEarnings(vendorId, resolvePeriod(req.query.period));
    return res.status(200).json({ status: "SUCCESS", ...earnings });
  } catch (error) {
    return serverError(res, "Failed to fetch earnings overview", error);
  }
};

/**
 * @route GET /api/transactions/vendor/:vendorId/analytics?period=1M
 */
export const getEarningsAnalytics = async (req, res) => {
  try {
    const { vendorId } = req.params;
    if (!(await vendorExists(vendorId))) {
      return res.status(404).json({ status: "FAILED", message: "Vendor not found" });
    }
    const { period, chart } = await getVendorEarnings(vendorId, resolvePeriod(req.query.period));
    return res.status(200).json({ status: "SUCCESS", period, chart });
  } catch (error) {
    return serverError(res, "Failed to fetch earnings analytics", error);
  }
};

/**
 * @route GET /api/transactions/vendor/:vendorId/upcoming?page=1&limit=20
 */
export const getUpcomingTransactions = async (req, res) => {
  try {
    const { vendorId } = req.params;
    if (!(await vendorExists(vendorId))) {
      return res.status(404).json({ status: "FAILED", message: "Vendor not found" });
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, parseInt(req.query.limit, 10) || 20);
    const upcoming = await getUpcomingPayments(vendorId);
    const transactions = upcoming.slice((page - 1) * limit, page * limit);
    return res.status(200).json({
      status: "SUCCESS",
      count: transactions.length,
      total: upcoming.length,
      page,
      totalPages: Math.ceil(upcoming.length / limit),
      transactions,
    });
  } catch (error) {
    return serverError(res, "Failed to fetch upcoming transactions", error);
  }
};

/**
 * @route GET /api/transactions/booking/:bookingId/timeline
 */
export const getPaymentTimeline = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = bookingId.startsWith("EVT")
      ? await Booking.findOne({ bookingId })
      : await Booking.findById(bookingId);

    if (!booking) {
      return res.status(404).json({ status: "FAILED", message: "Booking not found" });
    }

    const nextPayment =
      booking.paymentMilestones.find((m) => m.status === "PaymentDue") ??
      booking.paymentMilestones.find((m) => m.status === "Pending");

    return res.status(200).json({
      status: "SUCCESS",
      bookingId: booking.bookingId,
      customerName: booking.customer.name,
      eventDate: booking.eventDate,
      totalAmount: booking.totalAmount,
      totalReceived: booking.totalReceived,
      nextPaymentDue: nextPayment
        ? {
            milestoneTitle: nextPayment.title,
            amount: nextPayment.amount,
            dueDate: nextPayment.dueDate,
            status: nextPayment.status,
          }
        : null,
      milestones: booking.paymentMilestones,
    });
  } catch (error) {
    return serverError(res, "Failed to fetch payment timeline", error);
  }
};
