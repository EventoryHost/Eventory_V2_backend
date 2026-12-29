import Booking from "../models/Booking.js";
import CartHistory from "../models/CartHistory.js";
import CartItem from "../models/CartItem.js";
import Customer from "../models/Customer.js";
import Package from "../models/Package.js";
import { computeQuoteForLines } from "../services/cartPricingService.js";
import { normalizePhone } from "../utils/phone.js";
import { round2 } from "../utils/money.js";
import { escapeRegex } from "../utils/escapeRegex.js";
import { resolveVendorForPackage } from "../utils/resolveVendor.js";
import { checkVendorLocation } from "../utils/serviceability.js";
import { normalizeServiceAreas } from "../utils/serviceAreas.js";
import { attachVendors, vendorRefsFor } from "./adminBookingController.js";
import { findOrCreateCustomer } from "./adminBookingOpsController.js";
import { createCartItem, getOrCreateCart } from "./customerCartController.js";

// What the customer's cart page will show for this line: package + add-ons +
// GST + service fee, and the token due at booking. Null when it can't be
// priced — the item is already saved by then, so this must not fail the call.
const priceOf = async (item) => {
  try {
    const quote = await computeQuoteForLines([{ ...item.toObject(), lineId: item._id }]);
    const line = quote?.lines[0];
    if (!line?.available) return null;
    return {
      total: round2(line.lineTotalInclGst + (line.convenienceFee || 0)),
      token: line.token.tokenConfigured ? line.token.tokenAmount : null,
    };
  } catch (error) {
    console.error("[adminCart] price new item:", error);
    return null;
  }
};

/**
 * @route POST /api/admin/carts/items
 * @desc  The admin puts a package in a customer's cart, for the customer to
 *        review and pay for. The account is matched by mobile number, or
 *        opened, exactly like an admin booking (findOrCreateCustomer).
 */
export const addItemToCustomerCart = async (req, res) => {
  try {
    const { customer: contact, ...input } = req.body;

    const existing = await Customer.findOne({ phone: normalizePhone(contact.phone) }).select("isDeactivated").lean();
    if (existing?.isDeactivated) {
      return res.status(409).json({ success: false, message: "This customer's account is deactivated, so they can't open their cart" });
    }

    let customer;
    const { error, cart, item } = await createCartItem(
      input,
      async () => {
        customer = await findOrCreateCustomer(contact);
        return getOrCreateCart({ customer });
      },
      { checkSlot: true, checkLocation: true, eventMeta: { source: "admin" } }
    );
    if (error) return res.status(error.code).json({ success: false, message: error.message });

    const [price, cartItemCount] = await Promise.all([priceOf(item), CartItem.countDocuments({ cartId: cart._id })]);
    return res.status(201).json({
      success: true,
      data: {
        itemId: item._id,
        cartItemCount,
        customer: { _id: customer._id, id: customer.id, name: customer.name, phone: customer.phone },
        package: { name: item.packageSnapshot.name, variantType: item.packageSnapshot.variantType ?? null },
        eventDetails: item.eventDetails,
        addOns: item.selectedAddOns.map(({ name, quantity }) => ({ name, quantity })),
        price,
      },
    });
  } catch (error) {
    console.error("[adminCart] add item:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * @route GET /api/admin/carts/serviceability?packageId&location
 * @desc  The areas the package's vendor serves and, when a location is given,
 *        whether it is one of them — the same check adding to a cart makes.
 */
export const getCartServiceability = async (req, res) => {
  try {
    const { packageId, location } = req.query;
    const pkg = await Package.findById(packageId).select("vendorId").lean();
    if (!pkg) return res.status(404).json({ success: false, message: "Package not found" });
    const vendor = await resolveVendorForPackage(pkg.vendorId, "_id id serviceAreas");
    return res.status(200).json({
      success: true,
      data: {
        areas: normalizeServiceAreas(vendor?.serviceAreas),
        check: location ? checkVendorLocation(location, vendor?.serviceAreas) : null,
      },
    });
  } catch (error) {
    console.error("[adminCart] serviceability:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// What became of each row: still in the cart, and the booking the customer
// made for that package after adding it (cart items outlive a booking until
// the customer removes them, so "in cart" alone doesn't mean unpaid).
const withOutcome = async (rows, customers) => {
  const refsOf = (row) => {
    const customer = customers.get(row.customerId);
    return [row.customerId, customer?.id].filter(Boolean);
  };
  const [live, bookings] = await Promise.all([
    CartItem.find({ _id: { $in: rows.map((r) => r.cartItemId) } }).select("_id").lean(),
    Booking.find({ customerId: { $in: rows.flatMap(refsOf) }, packageId: { $in: rows.map((r) => r.packageId) } })
      .select("bookingId customerId packageId eventDate createdAt")
      .sort({ createdAt: 1 })
      .lean(),
  ]);
  const liveIds = new Set(live.map((i) => String(i._id)));
  return rows.map((row) => ({
    ...row,
    inCart: liveIds.has(row.cartItemId),
    bookingId:
      bookings.find(
        (b) => refsOf(row).includes(String(b.customerId)) && String(b.packageId) === row.packageId && b.createdAt >= row.addedAt
      )?.bookingId ?? null,
  }));
};

/**
 * @route GET /api/admin/carts/history
 * @desc  Every package added to a customer's cart, by the admin or by the
 *        customer, including ones since removed or booked. Newest first.
 */
export const listCartHistory = async (req, res) => {
  try {
    const { page, limit, search, vendor, addedBy, dateFrom, dateTo, sortBy, sortOrder } = req.query;

    const query = {};
    if (addedBy) query.addedBy = addedBy;
    if (vendor) query.vendorId = { $in: await vendorRefsFor(vendor, { fuzzy: true }) };
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: "i" };
      const matches = await Customer.find({ $or: [{ name: rx }, { phone: rx }, { email: rx }] }).select("_id").lean();
      query.$or = [{ customerId: { $in: matches.map((c) => String(c._id)) } }, { "packageSnapshot.name": rx }];
    }
    if (dateFrom || dateTo) {
      query["eventDetails.date"] = {
        ...(dateFrom && { $gte: new Date(`${dateFrom}T00:00:00.000Z`) }),
        ...(dateTo && { $lte: new Date(`${dateTo}T23:59:59.999Z`) }),
      };
    }

    const direction = sortOrder === "asc" ? 1 : -1;
    const [rows, total] = await Promise.all([
      CartHistory.find(query)
        .sort({ [sortBy === "eventDate" ? "eventDetails.date" : "addedAt"]: direction, _id: direction })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      CartHistory.countDocuments(query),
    ]);

    const accounts = await Customer.find({ _id: { $in: rows.map((r) => r.customerId) } }).select("_id id name phone email").lean();
    const customers = new Map(accounts.map((c) => [String(c._id), c]));
    const data = (await attachVendors(await withOutcome(rows, customers))).map((row) => ({
      ...row,
      customer: customers.get(row.customerId) ?? null,
    }));

    return res.status(200).json({ success: true, data, pagination: { total, page, pages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error("[adminCart] history:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
