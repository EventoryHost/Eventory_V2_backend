const signature = (addOn) => ({
  name: addOn.name,
  addOnType: addOn.addOnType ?? null,
  category: addOn.category ?? null,
  subCategory: addOn.subCategory ?? null,
  price: addOn.price ?? 0,
  billingUnit: addOn.billingUnit ?? null,
  quantity: addOn.quantity ?? 1,
  image: addOn.image ?? null,
  details: addOn.details ?? {},
});

/**
 * Replaces a booking's or enquiry's custom add-ons with the list the client
 * sent. Entries carrying the id of one already stored keep that id and its
 * addedAt; everything else is new. Returns whether the list changed.
 */
export const applyCustomAddOns = (record, customAddOns) => {
  const existing = new Map((record.customAddOns || []).map((a) => [String(a._id), a]));
  const before = JSON.stringify((record.customAddOns || []).map(signature));
  record.customAddOns = customAddOns.map((addOn) => {
    const previous = addOn.id ? existing.get(String(addOn.id)) : null;
    return {
      ...(previous ? { _id: previous._id, addedAt: previous.addedAt } : {}),
      name: addOn.name.trim(),
      addOnType: addOn.addOnType?.trim() || null,
      category: addOn.category?.trim() || null,
      subCategory: addOn.subCategory?.trim() || null,
      price: addOn.price ?? 0,
      billingUnit: addOn.billingUnit?.trim() || null,
      quantity: addOn.quantity ?? 1,
      image: addOn.image || null,
      details: addOn.details || {},
    };
  });
  return before !== JSON.stringify(record.customAddOns.map(signature));
};
