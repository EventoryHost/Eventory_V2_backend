import { round2 } from "./money.js";

/** A cart line's package + add-ons + chargeable items, before GST and service fee. */
export const cartLineSubtotal = (item) =>
  round2(
    (item.packageSnapshot?.price || 0) * (item.quantity ?? 1) +
      (item.selectedAddOns || []).reduce((sum, a) => sum + a.price * a.quantity, 0) +
      (item.selectedItems || []).filter((s) => s.isChargeable).reduce((sum, s) => sum + (s.price || 0), 0)
  );
