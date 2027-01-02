import assert from "node:assert/strict";
import { createRequire } from "node:module";

if (!process.env.FIRESTORE_EMULATOR_HOST || process.env.GCLOUD_PROJECT !== "demo-inventory-stock") throw new Error("Run only with the isolated demo emulators.");
const require = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const app = initializeApp({ projectId: "demo-inventory-stock" });
const db = getFirestore(app);
const waitFor = async (condition) => {
  for (let i = 0; i < 80; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Timed out waiting for the stock function.");
};
const data = async (path) => (await db.doc(path).get()).data();

await db.doc("inventoryProducts/trigger-manual").set({ stock: 0 });
await db.doc("salesOrders/trigger-order").set({ status: "Confirmed", lines: [{ productId: "trigger-manual", qty: 1 }] });
await db.doc("salesOrders/trigger-order").update({ status: "Packed" });
await waitFor(async () => (await data("salesOrders/trigger-order"))?.inventoryStockTracking?.applied === true);
assert.equal((await data("inventoryProducts/trigger-manual")).stock, -1);
await db.doc("salesOrders/trigger-order").update({ status: "Dispatched", inventoryStatus: "Dispatched" });
await new Promise((resolve) => setTimeout(resolve, 1000));
assert.equal((await data("inventoryProducts/trigger-manual")).stock, -1);
await db.doc("salesOrders/trigger-order").update({ status: "Returned", inventoryStatus: "Returned" });
await waitFor(async () => (await data("salesOrders/trigger-order"))?.inventoryStockTracking?.applied === false);
assert.equal((await data("inventoryProducts/trigger-manual")).stock, 0);

const identity = JSON.stringify(["shade", "red"]);
await db.doc("products/trigger-color").set({ variants: [{ id: "shade::red", attribute: "Shade", value: "Red", stock: 7 }] });
await db.doc("settings/manualAppStock").set({ products: { "trigger-color": { variantKeys: { [identity]: 0 } } } });
await db.doc("orders/trigger-app").set({ status: "Confirmed", orderStatus: "Confirmed", items: [{ id: "trigger-color", name: "Color • Red", quantity: 1 }] });
await db.doc("orders/trigger-app").update({ status: "Packed", orderStatus: "Packed" });
await waitFor(async () => (await data("salesOrders/trigger-app"))?.inventoryStockTracking?.applied === true);
assert.equal((await data("settings/manualAppStock")).products["trigger-color"].variantKeys[identity], -1);
assert.equal((await data("products/trigger-color")).variants[0].stock, 7);
await db.doc("orders/trigger-app").update({ status: "Cancelled", orderStatus: "Cancelled" });
await waitFor(async () => (await data("salesOrders/trigger-app"))?.inventoryStockTracking?.applied === false);
assert.equal((await data("settings/manualAppStock")).products["trigger-color"].variantKeys[identity], 0);

await db.doc("salesOrders/trigger-error").set({ status: "Confirmed", lines: [{ productId: "missing-product", qty: 1 }] });
await db.doc("salesOrders/trigger-error").update({ status: "Packed" });
await waitFor(async () => Boolean((await data("salesOrders/trigger-error"))?.inventoryStockError));
assert.equal((await data("inventoryProducts/trigger-manual")).stock, 0);
await deleteApp(app);
console.log("Functions emulator: external status changes, negative stock, restoration, and failure reporting passed.");
