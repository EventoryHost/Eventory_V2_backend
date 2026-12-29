/**
 * Adds cart history rows for packages already sitting in customers' carts
 * from before history was recorded. Items removed before then can't be
 * recovered. Safe to re-run: existing rows are left as they are.
 *
 *   node backfill_cart_history.mjs                           # dry run, writes nothing
 *   node backfill_cart_history.mjs --apply --confirm-db dev  # name the connected database
 *
 * Connects with MONGO_URI from .env; --db overrides the database name.
 */
import "dotenv/config";
import mongoose from "mongoose";
import Cart from "./src/models/Cart.js";
import CartHistory from "./src/models/CartHistory.js";
import CartItem from "./src/models/CartItem.js";
import CommercialEvent from "./src/models/CommercialEvent.js";
import { cartHistoryUpserts } from "./src/services/cartHistoryService.js";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const apply = args.includes("--apply");

await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, ...(option("--db") && { dbName: option("--db") }) });
try {
  const db = mongoose.connection.db.databaseName;
  if (apply && option("--confirm-db") !== db) throw new Error(`Connected to "${db}". Pass --confirm-db ${db} to write to it.`);

  const carts = await Cart.find({ customerId: { $exists: true } }).select("customerId").lean();
  const customerByCart = new Map(carts.map((c) => [String(c._id), String(c.customerId)]));
  const items = await CartItem.find({ cartId: { $in: [...customerByCart.keys()] } }).lean();

  // The add event is written moments after its item; that is the only record of who added it.
  const adminAdds = await CommercialEvent.find({ type: "CART_ADD", "meta.source": "admin" }).select("customerId packageId at").lean();
  const addedByAdmin = (item, customerId) =>
    adminAdds.some(
      (e) => e.customerId === customerId && e.packageId === String(item.packageId) && Math.abs(e.at - item.createdAt) < 10_000
    );

  const upserts = items.flatMap((item) => {
    const customerId = customerByCart.get(String(item.cartId));
    return cartHistoryUpserts([item], customerId, addedByAdmin(item, customerId) ? "Admin" : "Customer");
  });
  console.log(`${db}: ${items.length} packages in ${carts.length} customer carts`);
  if (!apply) console.log("Dry run, nothing written.");
  else if (upserts.length) {
    await CartHistory.createIndexes();
    console.log(`${(await CartHistory.bulkWrite(upserts)).upsertedCount} history rows added`);
  }
} finally {
  await mongoose.disconnect();
}
