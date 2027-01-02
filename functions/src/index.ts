import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { logger } from "firebase-functions";
import { changeOrderStatusWithStock } from "../../src/services/orderStock";
import type { SalesOrder, SalesStatus } from "../../src/types";

initializeApp();
const db = getFirestore();
const relevant = new Map<string, SalesStatus>([
  ["packed", "Packed"], ["dispatched", "Dispatched"], ["delivered", "Delivered"],
  ["returned", "Returned"], ["cancelled", "Cancelled"],
]);

function readStatus(data: any, source: "orders" | "salesOrders"): string {
  return String(source === "orders" ? data?.orderStatus ?? data?.status ?? "" : data?.inventoryStatus ?? data?.status ?? data?.orderStatus ?? "").trim().toLowerCase();
}

function watch(source: "orders" | "salesOrders") {
  return onDocumentWritten({ document: `${source}/{orderId}`, region: "asia-south1" }, async (event) => {
    const after = event.data?.after;
    if (!after?.exists) return;
    const beforeStatus = readStatus(event.data?.before?.data(), source);
    const afterData = after.data();
    const afterStatus = readStatus(afterData, source);
    const status = relevant.get(afterStatus);
    if (!status || beforeStatus === afterStatus) return;
    const order = { id: event.params.orderId, orderNo: String(afterData?.orderNo ?? afterData?.orderRef ?? afterData?.orderId ?? event.params.orderId) } as SalesOrder;
    try {
      // The guard prevents an older event from changing a newer status.
      await changeOrderStatusWithStock(db as any, order, status, { source });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not update inventory stock.";
      logger.error("Inventory stock update failed", { orderId: event.params.orderId, source, status, message });
      const sourceRef = db.collection(source).doc(event.params.orderId);
      const salesRef = db.collection("salesOrders").doc(event.params.orderId);
      await db.runTransaction(async (tx) => {
        const [current, currentSales] = await Promise.all([tx.get(sourceRef), tx.get(salesRef)]);
        const tracking = currentSales.data()?.inventoryStockTracking;
        const isApplied = tracking?.applied === true;
        const alreadyReconciled = tracking && (afterStatus === "returned" || afterStatus === "cancelled" ? !isApplied : isApplied);
        if (!alreadyReconciled && current.exists && readStatus(current.data(), source) === afterStatus) {
          tx.set(salesRef, { status, inventoryStatus: status, inventoryStockError: message }, { merge: true });
        }
      });
    }
  });
}

export const onInventoryAppOrderChange = watch("orders");
export const onInventorySalesOrderChange = watch("salesOrders");
