import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run only against the Firestore emulator.");
const require = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const app = initializeApp({ projectId: "demo-inventory-stock" });
const db = getFirestore(app);
const bundle = await build({
  entryPoints: ["src/services/orderStock.ts"], bundle: true, write: false, platform: "node", format: "cjs",
  alias: { "firebase/firestore": "./functions/src/adminFirestore.ts" },
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports);
const { changeOrderStatusWithStock } = module.exports;
const order = (id) => ({ id, orderNo: id });
const get = async (path) => (await db.doc(path).get()).data();

await db.doc("salesOrders/emulator-manual").set({ status: "Confirmed", lines: [{ productId: "m", qty: 1 }, { productId: "mv__red", qty: 2 }] });
await db.doc("inventoryProducts/m").set({ stock: 0 });
await db.doc("inventoryProducts/mv").set({ variants: [{ id: "red", stock: 0 }, { id: "blue", stock: 5 }] });
await Promise.all([changeOrderStatusWithStock(db, order("emulator-manual"), "Packed"), changeOrderStatusWithStock(db, order("emulator-manual"), "Packed")]);
assert.equal((await get("inventoryProducts/m")).stock, -1);
assert.equal((await get("inventoryProducts/mv")).variants[0].stock, -2);
await changeOrderStatusWithStock(db, order("emulator-manual"), "Dispatched");
await changeOrderStatusWithStock(db, order("emulator-manual"), "Delivered");
assert.equal((await get("inventoryProducts/m")).stock, -1);
await changeOrderStatusWithStock(db, order("emulator-manual"), "Returned");
await changeOrderStatusWithStock(db, order("emulator-manual"), "Returned");
assert.equal((await get("inventoryProducts/m")).stock, 0);
assert.equal((await get("inventoryProducts/mv")).variants[0].stock, 0);

const identity = JSON.stringify(["shade", "red"]);
await db.doc("orders/emulator-app").set({ status: "Confirmed", items: [{ id: "a", name: "Color • Red", quantity: 1 }] });
await db.doc("products/a").set({ variants: [{ id: "shade::red", attribute: "Shade", value: "Red", stock: 5 }] });
await db.doc("settings/manualAppStock").set({ products: { a: { variantKeys: { [identity]: 0 } } } });
await changeOrderStatusWithStock(db, order("emulator-app"), "Packed");
assert.equal((await get("settings/manualAppStock")).products.a.variantKeys[identity], -1);
assert.equal((await get("products/a")).variants[0].stock, 5);
await changeOrderStatusWithStock(db, order("emulator-app"), "Cancelled");
assert.equal((await get("settings/manualAppStock")).products.a.variantKeys[identity], 0);

await db.doc("salesOrders/concurrent-1").set({ status: "Confirmed", lines: [{ productId: "m", qty: 1 }] });
await db.doc("salesOrders/concurrent-2").set({ status: "Confirmed", lines: [{ productId: "m", qty: 1 }] });
await Promise.all([changeOrderStatusWithStock(db, order("concurrent-1"), "Packed"), changeOrderStatusWithStock(db, order("concurrent-2"), "Packed")]);
assert.equal((await get("inventoryProducts/m")).stock, -2);
await Promise.all([changeOrderStatusWithStock(db, order("concurrent-1"), "Cancelled"), changeOrderStatusWithStock(db, order("concurrent-2"), "Returned")]);
assert.equal((await get("inventoryProducts/m")).stock, 0);

await db.doc("orders/concurrent-app-1").set({ status: "Confirmed", items: [{ id: "a", name: "Color • Red", quantity: 1 }] });
await db.doc("orders/concurrent-app-2").set({ status: "Confirmed", items: [{ id: "a", name: "Color • Red", quantity: 1 }] });
await Promise.all([changeOrderStatusWithStock(db, order("concurrent-app-1"), "Packed"), changeOrderStatusWithStock(db, order("concurrent-app-2"), "Packed")]);
assert.equal((await get("settings/manualAppStock")).products.a.variantKeys[identity], -2);
await Promise.all([changeOrderStatusWithStock(db, order("concurrent-app-1"), "Cancelled"), changeOrderStatusWithStock(db, order("concurrent-app-2"), "Returned")]);
assert.equal((await get("settings/manualAppStock")).products.a.variantKeys[identity], 0);

await db.doc("salesOrders/emulator-missing").set({ status: "Confirmed", lines: [{ productId: "m", qty: 1 }, { productId: "missing", qty: 1 }] });
await assert.rejects(changeOrderStatusWithStock(db, order("emulator-missing"), "Packed"));
assert.equal((await get("salesOrders/emulator-missing")).status, "Confirmed");
assert.equal((await get("inventoryProducts/m")).stock, 0);
console.log("Firestore emulator: stock, variants, duplicate delivery, return, and atomic failure passed.");
await deleteApp(app);
