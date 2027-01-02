import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { build } from "esbuild";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run only against the Firestore emulator.");
const require = createRequire(import.meta.url);
const { initializeTestEnvironment, assertFails } = require("@firebase/rules-unit-testing");
const { doc, getDoc, setDoc } = require("firebase/firestore");
const environment = await initializeTestEnvironment({ projectId: "demo-inventory-stock", firestore: { rules: readFileSync("firestore.rules", "utf8") } });
const bundle = await build({ entryPoints: ["src/services/orderStock.ts"], bundle: true, write: false, platform: "node", format: "cjs", packages: "external" });
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports);
const { changeOrderStatusWithStock } = module.exports;
const admin = environment.authenticatedContext("admin-user", { admin: true }).firestore();
const otherAdmin = environment.authenticatedContext("other-admin", { admin: true }).firestore();
const nonAdmin = environment.authenticatedContext("customer").firestore();
await environment.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, "salesOrders", "rules-manual"), { status: "Confirmed", lines: [{ productId: "manual", qty: 1 }] });
  await setDoc(doc(db, "inventoryProducts", "manual"), { stock: 0 });
  await setDoc(doc(db, "salesOrders", "rules-denied"), { status: "Confirmed", lines: [{ productId: "manual", qty: 1 }] });
});
await Promise.all([
  changeOrderStatusWithStock(admin, { id: "rules-manual", orderNo: "rules-manual" }, "Packed"),
  changeOrderStatusWithStock(otherAdmin, { id: "rules-manual", orderNo: "rules-manual" }, "Packed"),
]);
assert.equal((await getDoc(doc(admin, "inventoryProducts", "manual"))).data().stock, -1);
assert.equal((await getDoc(doc(otherAdmin, "inventoryProducts", "manual"))).data().stock, -1);
await assertFails(changeOrderStatusWithStock(nonAdmin, { id: "rules-denied", orderNo: "rules-denied" }, "Packed"));
assert.equal((await getDoc(doc(admin, "salesOrders", "rules-denied"))).data().status, "Confirmed");
await changeOrderStatusWithStock(admin, { id: "rules-manual", orderNo: "rules-manual" }, "Returned");
assert.equal((await getDoc(doc(otherAdmin, "inventoryProducts", "manual"))).data().stock, 0);
await environment.cleanup();
console.log("Firestore rules: two admins sync stock, customer is denied, and return restores stock.");
