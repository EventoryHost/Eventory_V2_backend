import mongoose from "mongoose";

/**
 * One row per package put in a customer's cart, kept after the CartItem is
 * removed (CartItems are hard-deleted). Values are as they were when added.
 * No customer name/phone here: they are read from the account when listed.
 * Guest carts are recorded only once they are merged into an account.
 */
const CartHistorySchema = new mongoose.Schema(
  {
    cartItemId: { type: String, required: true, unique: true },
    customerId: { type: String, ref: "Customer", required: true, index: true }, // Customer _id
    vendorId: { type: String, ref: "Vendor", required: true, index: true },
    packageId: { type: String, ref: "Package", required: true },
    packageSnapshot: { name: String, price: Number, variantType: String },
    eventDetails: {
      eventType: { type: String, default: null },
      date: { type: Date, default: null },
      timeSlot: { type: String, default: null },
      guestCount: { type: Number, default: null },
      location: { type: String, default: null },
    },
    // Package + add-ons + chargeable items, before GST and service fee.
    subtotal: { type: Number, default: 0 },
    addedBy: { type: String, enum: ["Admin", "Customer"], default: "Customer" },
    addedAt: { type: Date, required: true, index: true },
  },
  { versionKey: false, collection: "customer_cart_history" }
);

export default mongoose.model("CartHistory", CartHistorySchema);
