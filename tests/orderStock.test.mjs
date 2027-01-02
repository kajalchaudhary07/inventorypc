import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

let database;
let sequence = 0;
let transactionQueue = Promise.resolve();

function merge(target, patch) {
  const result = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    result[key] = value && typeof value === "object" && !Array.isArray(value)
      ? merge(result[key] || {}, value)
      : structuredClone(value);
  }
  return result;
}

globalThis.__orderStockMock = {
  collection: (_db, path) => ({ path }),
  doc: (...args) => args.length === 1 ? `${args[0].path}/movement-${++sequence}` : args.slice(1).join("/"),
  runTransaction: (_db, operation) => {
    const task = transactionQueue.then(async () => {
      const writes = [];
      let hasWritten = false;
      const tx = {
        get: async (ref) => {
          assert.equal(hasWritten, false, "all reads must precede writes");
          return { id: ref.split("/").at(-1), exists: () => database.has(ref), data: () => structuredClone(database.get(ref)) };
        },
        set: (ref, data, options) => { hasWritten = true; writes.push([ref, data, options?.merge]); },
        update: (ref, data) => { hasWritten = true; writes.push([ref, data, true]); },
      };
      const result = await operation(tx);
      for (const [ref, data, shouldMerge] of writes) database.set(ref, shouldMerge ? merge(database.get(ref) || {}, data) : structuredClone(data));
      return result;
    });
    transactionQueue = task.catch(() => {});
    return task;
  },
};

const fakeFirebase = {
  name: "fake-firestore",
  setup(builder) {
    builder.onResolve({ filter: /^firebase\/firestore$/ }, () => ({ path: "firebase", namespace: "fake" }));
    builder.onLoad({ filter: /.*/, namespace: "fake" }, () => ({
      contents: "export const doc=globalThis.__orderStockMock.doc; export const collection=globalThis.__orderStockMock.collection; export const runTransaction=globalThis.__orderStockMock.runTransaction;",
      loader: "js",
    }));
  },
};
const bundle = await build({ entryPoints: ["src/services/orderStock.ts"], bundle: true, write: false, platform: "node", format: "esm", plugins: [fakeFirebase] });
const { changeOrderStatusWithStock } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const order = (id) => ({ id, orderNo: id });

test("manual products deduct once, allow negative stock, and restore on return or cancellation", async () => {
  database = new Map([
    ["salesOrders/m1", { status: "Confirmed", lines: [{ productId: "simple", qty: 1 }, { productId: "color__red", qty: 2 }] }],
    ["inventoryProducts/simple", { name: "Simple", stock: 0 }],
    ["inventoryProducts/color", { name: "Color", variants: [{ id: "red", stock: 0 }, { id: "blue", stock: 4 }] }],
  ]);
  await Promise.all([changeOrderStatusWithStock({}, order("m1"), "Packed"), changeOrderStatusWithStock({}, order("m1"), "Packed")]);
  assert.equal(database.get("inventoryProducts/simple").stock, -1);
  assert.equal(database.get("inventoryProducts/color").variants[0].stock, -2);
  await changeOrderStatusWithStock({}, order("m1"), "Dispatched");
  await changeOrderStatusWithStock({}, order("m1"), "Delivered");
  assert.equal(database.get("inventoryProducts/simple").stock, -1);
  await changeOrderStatusWithStock({}, order("m1"), "Returned");
  await changeOrderStatusWithStock({}, order("m1"), "Returned");
  assert.equal(database.get("inventoryProducts/simple").stock, 0);
  assert.equal(database.get("inventoryProducts/color").variants[0].stock, 0);
  await changeOrderStatusWithStock({}, order("m1"), "Packed");
  await changeOrderStatusWithStock({}, order("m1"), "Cancelled");
  assert.equal(database.get("inventoryProducts/simple").stock, 0);
});

test("app variant stock uses inventory overrides and restores without changing the app catalog", async () => {
  const identity = JSON.stringify(["shade", "red"]);
  database = new Map([
    ["orders/a1", { status: "Confirmed", items: [{ id: "color", name: "Color • Red", quantity: 1 }] }],
    ["products/color", { name: "Color", variants: [{ id: "shade::red", attribute: "Shade", value: "Red", stock: 5 }] }],
    ["settings/manualAppStock", { products: { color: { variantKeys: { [identity]: 0 } } } }],
  ]);
  await changeOrderStatusWithStock({}, order("a1"), "Packed");
  assert.equal(database.get("settings/manualAppStock").products.color.variantKeys[identity], -1);
  assert.equal(database.get("products/color").variants[0].stock, 5);
  await changeOrderStatusWithStock({}, order("a1"), "Cancelled");
  assert.equal(database.get("settings/manualAppStock").products.color.variantKeys[identity], 0);
  assert.equal(database.get("products/color").variants[0].stock, 5);
});

test("missing products or unidentified variants reject the status update without changing stock", async () => {
  database = new Map([
    ["salesOrders/missing", { status: "Confirmed", lines: [{ productId: "exists", qty: 1 }, { productId: "absent", qty: 1 }] }],
    ["inventoryProducts/exists", { stock: 4 }],
    ["salesOrders/ambiguous", { status: "Confirmed", lines: [{ productId: "color", qty: 1, name: "Color" }] }],
    ["products/color", { variants: [{ id: "red", value: "Red" }, { id: "blue", value: "Blue" }] }],
  ]);
  await assert.rejects(changeOrderStatusWithStock({}, order("missing"), "Packed"));
  assert.equal(database.get("salesOrders/missing").status, "Confirmed");
  assert.equal(database.get("inventoryProducts/exists").stock, 4);
  await assert.rejects(changeOrderStatusWithStock({}, order("ambiguous"), "Delivered"));
  assert.equal(database.get("salesOrders/ambiguous").status, "Confirmed");
});

test("a delayed status event cannot overwrite a newer status or deduct stock", async () => {
  database = new Map([
    ["orders/late", { status: "Cancelled", orderStatus: "Cancelled", items: [{ id: "simple", quantity: 1 }] }],
    ["products/simple", { stock: 2 }],
  ]);
  await changeOrderStatusWithStock({}, order("late"), "Packed", { source: "orders" });
  assert.equal(database.get("orders/late").status, "Cancelled");
  assert.equal(database.has("settings/manualAppStock"), false);
  assert.equal(database.has("salesOrders/late"), false);
});
