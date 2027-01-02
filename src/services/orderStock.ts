import { collection, doc, runTransaction, type Firestore } from "firebase/firestore";
import { inventoryStockAction, parseDeliveryStockItems, findDeliveryVariant, type StockLedgerItem, type StockVariant } from "@/lib/stockDelivery";
import { variantStockIdentity } from "@/lib/variantStock";
import type { SalesOrder, SalesStatus } from "@/types";

type RecordValue = Record<string, any>;

function quantityOf(item: RecordValue): number {
  const amount = Number(item.stock ?? item.quantity ?? item.qty ?? 0);
  if (!Number.isFinite(amount)) throw new Error("A product has an invalid stock value. Correct it before updating the order.");
  return amount;
}

/** Atomically update an order status and inventory-only stock. */
export async function changeOrderStatusWithStock(
  db: Firestore,
  order: SalesOrder,
  status: SalesStatus,
  guard?: { source: "orders" | "salesOrders" },
): Promise<void> {
  const salesRef = doc(db, "salesOrders", order.id);
  const appOrderRef = doc(db, "orders", order.id);
  const stockRef = doc(db, "settings", "manualAppStock");
  await runTransaction(db, async (tx) => {
    const [salesSnap, appOrderSnap, stockSnap] = await Promise.all([tx.get(salesRef), tx.get(appOrderRef), tx.get(stockRef)]);
    if (!salesSnap.exists() && !appOrderSnap.exists()) throw new Error("Order not found. Refresh and try again.");
    const sales = salesSnap.data() || {};
    const appOrder = appOrderSnap.data() || {};
    if (guard) {
      const current = guard.source === "orders" ? appOrder.orderStatus ?? appOrder.status : sales.inventoryStatus ?? sales.status;
      if (String(current ?? "").trim().toLowerCase() !== status.toLowerCase()) return;
    }
    const tracking = sales.inventoryStockTracking as { applied?: boolean; items?: StockLedgerItem[] } | undefined;
    const action = inventoryStockAction(status, tracking?.applied === true);
    const now = Date.now();
    const stamp: RecordValue = { status, inventoryStatus: status, updatedAt: now, inventoryStockError: null };
    if (status === "Packed" && !sales.packedAt && !order.packedAt) stamp.packedAt = now;
    if (status === "Delivered" && !sales.deliveredAt && !order.deliveredAt) stamp.deliveredAt = now;
    if (status === "Returned" && !sales.returnedAt && !order.returnedAt) stamp.returnedAt = now;
    if (status === "Cancelled" && !sales.cancelledAt && !order.cancelledAt) stamp.cancelledAt = now;

    if (action !== "none") {
      const rawLines = [sales.items, sales.lines, appOrder.items, appOrder.lines].find((items) => Array.isArray(items) && items.length > 0);
      const items = action === "restore"
        ? tracking?.items
        : parseDeliveryStockItems((rawLines || []).map((line: any) => ({ productId: String(line.productId || line.id || ""), qty: Number(line.quantity ?? line.qty), name: String(line.name || line.title || "") })));
      if (!items?.length) throw new Error("The order's stock details are missing. Stock and status were not changed.");
      if (items.length > 200) throw new Error("This order has too many items for an automatic stock update.");

      const productIds = [...new Set(items.map((item) => item.productId))];
      const productSnapshots = await Promise.all(productIds.map(async (id) => {
        const [manual, app] = await Promise.all([tx.get(doc(db, "inventoryProducts", id)), tx.get(doc(db, "products", id))]);
        if (manual.exists() && app.exists()) throw new Error(`Product ${id} exists in both catalogs; stock was not changed.`);
        if (!manual.exists() && !app.exists()) throw new Error(`Product ${id} was not found; stock was not changed.`);
        return { id, source: manual.exists() ? "manual" as const : "app" as const, data: { ...(manual.exists() ? manual.data() : app.data()), id } as RecordValue };
      }));
      const byId = new Map(productSnapshots.map((item) => [item.id, item]));
      const variantSnapshots = await Promise.all(items.map(async (item) => {
        const product = byId.get(item.productId)!;
        if (product.source !== "app" || !item.variantId) return null;
        return tx.get(doc(db, "products", item.productId, "variants", item.variantId));
      }));

      const stocks: RecordValue = structuredClone(stockSnap.data()?.products || {});
      const manualUpdates = new Map<string, RecordValue>();
      const ledger: StockLedgerItem[] = [];
      const movements: RecordValue[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const product = byId.get(item.productId)!;
        if (action === "restore" && "source" in item && item.source !== product.source) throw new Error("Product source changed; review stock manually.");
        const data = manualUpdates.get(item.productId) || structuredClone(product.data);
        const inline: StockVariant[] = Array.isArray(data.variants) ? data.variants : [];
        const sub = variantSnapshots[i];
        const docVariant = sub?.exists() ? { ...sub.data(), id: sub.id } as StockVariant : undefined;
        let variant: StockVariant | undefined;
        if (docVariant) variant = docVariant;
        else {
          if (!inline.length && !item.variantId && String(item.itemName || "").includes(" • ")) {
            throw new Error("The ordered variant could not be identified; stock and status were not changed.");
          }
          variant = findDeliveryVariant(inline, item.variantId, item.itemName);
        }
        const priorIdentity = (item as Partial<StockLedgerItem>).identity;
        const identity = priorIdentity ?? (variant ? variantStockIdentity(variant) ?? undefined : undefined);
        const matches = identity ? inline.filter((v) => variantStockIdentity(v) === identity) : [];
        if (matches.length > 1) throw new Error("A product has ambiguous variants; stock was not changed.");
        const matchedInline = matches[0] ?? (variant && inline.find((v) => v.id === variant!.id));
        if (product.source === "manual" && variant && !matchedInline) throw new Error("The ordered manual variant could not be found.");
        const amount = action === "deduct" ? -item.quantity : item.quantity;
        let balance: number;
        if (product.source === "manual") {
          const target = (variant ? matchedInline : data) as RecordValue;
          balance = quantityOf(target) + amount;
          target.stock = balance; target.quantity = balance; target.qty = balance;
          manualUpdates.set(item.productId, data);
        } else {
          const entry: RecordValue = stocks[item.productId] ||= {};
          if (!variant) {
            balance = quantityOf({ stock: entry.stock ?? data.stock ?? data.quantity ?? data.qty ?? 0 }) + amount;
            entry.stock = balance;
          } else {
            const variantId = String(variant.id ?? variant.variantId ?? item.variantId ?? "");
            if (!variantId) throw new Error("The ordered variant has no usable ID.");
            const aliases = [...new Set([variantId, item.variantId, matchedInline?.id].filter(Boolean) as string[])];
            const previous = aliases.map((key) => entry.variants?.[key]).filter((value) => typeof value === "number");
            const stable = identity ? entry.variantKeys?.[identity] : undefined;
            if (stable == null && new Set(previous).size > 1) throw new Error("Variant stock values conflict. Correct the stock manually before updating this order.");
            const initial = stable ?? previous[0] ?? quantityOf(variant as RecordValue);
            balance = Number(initial) + amount;
            if (!Number.isFinite(balance)) throw new Error("Variant stock is invalid. Correct it before updating the order.");
            entry.variants ||= {};
            for (const key of aliases) entry.variants[key] = balance;
            if (identity) { entry.variantKeys ||= {}; entry.variantKeys[identity] = balance; }
          }
        }
        const variantId = variant ? String(variant.id ?? variant.variantId ?? item.variantId ?? "") : undefined;
        ledger.push({ productId: item.productId, ...(variantId ? { variantId } : {}), ...(identity ? { identity } : {}), ...(item.itemName ? { itemName: item.itemName } : {}), source: product.source, quantity: item.quantity });
        movements.push({ productId: variantId ? `${item.productId}__${variantId}` : item.productId, productName: item.itemName || data.name || item.productId, type: action === "deduct" ? "out" : "return", qty: amount, reason: `${action === "deduct" ? "Order fulfillment" : "Order returned or cancelled"} (${order.orderNo})`, balanceAfter: balance, createdAt: now });
      }

      // All reads are complete before the first write, as required by Firestore.
      for (const [id, data] of manualUpdates) {
        const patch = Array.isArray(data.variants) && data.variants.length ? { variants: data.variants, updatedAt: now } : { stock: data.stock, quantity: data.quantity, qty: data.qty, updatedAt: now };
        tx.update(doc(db, "inventoryProducts", id), patch);
      }
      if (ledger.some((item) => item.source === "app")) tx.set(stockRef, { products: stocks }, { merge: true });
      for (const movement of movements) tx.set(doc(collection(db, "stockMovements")), movement);
      stamp.inventoryStockTracking = { applied: action === "deduct", items: ledger, updatedAt: now };
    }

    tx.set(salesRef, stamp, { merge: true });
    if (appOrderSnap.exists()) tx.update(appOrderRef, { status, orderStatus: status, updatedAt: now });
  });
}
