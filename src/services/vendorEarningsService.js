import Booking, { PRE_ACCEPTANCE_STATUSES, slotOccupyingFilter } from "../models/Booking.js";

export const EARNINGS_PERIODS = ["1W", "1M", "6M", "1Y"];
export const DEFAULT_EARNINGS_PERIOD = "1M";

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const PERIOD_SHAPES = {
  "1W": { unit: "day", buckets: 7, size: 1 },
  "1M": { unit: "day", buckets: 5, size: 6 },
  "6M": { unit: "month", buckets: 6, size: 1 },
  "1Y": { unit: "month", buckets: 12, size: 1 },
};

const round2 = (n) => Math.round(n * 100) / 100;

const istParts = (date) => {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return { y: ist.getUTCFullYear(), m: ist.getUTCMonth(), d: ist.getUTCDate() };
};

const istInstant = (y, m, d) => new Date(Date.UTC(y, m, d) - IST_OFFSET_MS);

const bucketStart = (shape, now, offset) => {
  const { y, m, d } = istParts(now);
  if (shape.unit === "day") {
    const firstDay = d - (shape.buckets * shape.size - 1);
    return istInstant(y, m, firstDay + offset * shape.size);
  }
  return istInstant(y, m - (shape.buckets - 1) + offset, 1);
};

export const earningsWindow = (period, now = new Date()) => {
  const shape = PERIOD_SHAPES[period] ?? PERIOD_SHAPES[DEFAULT_EARNINGS_PERIOD];
  const buckets = Array.from({ length: shape.buckets }, (_, i) => ({
    start: bucketStart(shape, now, i),
    end: i === shape.buckets - 1 ? now : bucketStart(shape, now, i + 1),
  }));
  return {
    start: buckets[0].start,
    end: now,
    previousStart: bucketStart(shape, now, -shape.buckets),
    buckets,
  };
};

const receivedPayments = (vendorId, from, to) =>
  Booking.aggregate([
    { $match: { vendorId, "paymentMilestones.status": "Received" } },
    { $unwind: "$paymentMilestones" },
    {
      $match: {
        "paymentMilestones.status": "Received",
        "paymentMilestones.receivedDate": { $gte: from, $lt: to },
      },
    },
    {
      $project: {
        _id: 0,
        bookingId: { $toString: "$_id" },
        bookingRef: "$bookingId",
        customerName: "$customer.name",
        eventDate: 1,
        milestoneId: { $toString: "$paymentMilestones._id" },
        title: "$paymentMilestones.title",
        amount: "$paymentMilestones.amount",
        receivedDate: "$paymentMilestones.receivedDate",
      },
    },
    { $sort: { receivedDate: -1 } },
  ]);

const sumAmounts = (rows) => round2(rows.reduce((total, row) => total + (row.amount || 0), 0));

export const getUpcomingPayments = async (vendorId) => {
  const bookings = await Booking.find({ vendorId, ...slotOccupyingFilter() })
    .select("bookingId customer.name eventDate paymentMilestones")
    .lean();
  return bookings
    .flatMap((booking) =>
      (booking.paymentMilestones || [])
        .filter((m) => m.status !== "Received")
        .map((m) => ({
          bookingId: String(booking._id),
          bookingRef: booking.bookingId,
          customerName: booking.customer?.name ?? null,
          eventDate: booking.eventDate,
          milestoneId: String(m._id),
          title: m.title,
          amount: m.amount,
          status: m.status,
          dueDate: m.dueDate ?? booking.eventDate,
        }))
    )
    .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
};

const awaitingAcceptanceTotal = async (vendorId) => {
  const [row] = await Booking.aggregate([
    {
      $match: {
        vendorId,
        status: { $in: PRE_ACCEPTANCE_STATUSES },
        confirmedAt: null,
      },
    },
    { $group: { _id: null, total: { $sum: "$totalAmount" } } },
  ]);
  return round2(row?.total ?? 0);
};

export const getVendorEarnings = async (vendorId, period, now = new Date()) => {
  const window = earningsWindow(period, now);
  const [payments, previous, upcoming, availableToAccept, everReceived] = await Promise.all([
    receivedPayments(vendorId, window.start, now),
    receivedPayments(vendorId, window.previousStart, window.start),
    getUpcomingPayments(vendorId),
    awaitingAcceptanceTotal(vendorId),
    Booking.exists({ vendorId, "paymentMilestones.status": "Received" }),
  ]);

  const totalRevenue = sumAmounts(payments);
  const previousRevenue = sumAmounts(previous);
  const chart = window.buckets.map(({ start, end }) => ({
    start,
    end,
    amount: sumAmounts(payments.filter((p) => p.receivedDate >= start && p.receivedDate < end)),
  }));

  return {
    period: PERIOD_SHAPES[period] ? period : DEFAULT_EARNINGS_PERIOD,
    from: window.start,
    to: now,
    hasEarnings: Boolean(everReceived) || upcoming.length > 0,
    totalRevenue,
    previousRevenue,
    percentageChange:
      previousRevenue > 0 ? Math.round(((totalRevenue - previousRevenue) / previousRevenue) * 100) : null,
    availableToAccept,
    dueAmount: sumAmounts(upcoming),
    chart,
    received: payments,
    upcoming,
  };
};
