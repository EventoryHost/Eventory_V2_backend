import CartItem from "../models/CartItem.js";
import Customer from "../models/Customer.js";
import { computeQuoteForLines } from "../services/cartPricingService.js";
import { normalizePhone } from "../utils/phone.js";
import { round2 } from "../utils/money.js";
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
      { checkSlot: true, eventMeta: { source: "admin" } }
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
