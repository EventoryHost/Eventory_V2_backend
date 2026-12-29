import CartHistory from "../models/CartHistory.js";
import { cartLineSubtotal } from "../utils/cartLineSubtotal.js";

const toHistory = (item, customerId, addedBy) => ({
  cartItemId: String(item._id),
  customerId: String(customerId),
  vendorId: String(item.vendorId),
  packageId: String(item.packageId),
  packageSnapshot: {
    name: item.packageSnapshot?.name,
    price: item.packageSnapshot?.price,
    variantType: item.packageSnapshot?.variantType,
  },
  eventDetails: {
    eventType: item.eventDetails?.eventType ?? null,
    date: item.eventDetails?.date ?? null,
    timeSlot: item.eventDetails?.timeSlot ?? null,
    guestCount: item.eventDetails?.guestCount ?? null,
    location: item.eventDetails?.location ?? null,
  },
  subtotal: cartLineSubtotal(item),
  addedBy,
  addedAt: item.createdAt,
});

/** Upserts on the cart item, so recording the same item twice keeps the first row. */
export const cartHistoryUpserts = (items, customerId, addedBy = "Customer") =>
  items.map((item) => ({
    updateOne: {
      filter: { cartItemId: String(item._id) },
      update: { $setOnInsert: toHistory(item, customerId, addedBy) },
      upsert: true,
    },
  }));

/** Never throws: the package is already in the cart, so a failed history row must not fail the add. */
export async function recordCartHistory(items, customerId, addedBy) {
  if (!customerId || !items.length) return;
  try {
    await CartHistory.bulkWrite(cartHistoryUpserts(items, customerId, addedBy));
  } catch (error) {
    console.error("[cartHistory] not recorded:", error.message);
  }
}
