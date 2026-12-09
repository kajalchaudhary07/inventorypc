import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  setDoc,
  updateDoc,
  runTransaction,
} from "firebase/firestore";
import { db, isFirebaseConfigured } from "@/lib/firebase";
import { useDataStore } from "@/store/dataStore";
import { useAuthStore } from "@/store/authStore";
import { useUIStore } from "@/store/uiStore";
import { uid, inr } from "@/lib/utils";
import { orderTotals } from "@/lib/calc";

import {
  saveProductOverride,
  saveVariantStockOverride,
  applyVariantStockOverrides,
} from "@/services/productOverrides";
import type {
  ActivityLog,
  CollectionName,
  MovementType,
  OrderLine,
  Product,
  PurchaseOrder,
  SalesOrder,
  SalesStatus,
  StockMovement,
  DetailFieldsConfig,
} from "@/types";

const COLLECTIONS: CollectionName[] = [
  "products",
  "itemGroups",
  "salons",
  "vendors",
  "stockMovements",
  "purchaseOrders",
  "salesOrders",
  "activityLogs",
];

// Normalize variant docs from subcollection or inline product.variants array (admin dashboard).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeVariantEntry(v: any, index: number): any {
  if (!v || typeof v !== "object") return null;
  const name =
    v.name ||
    v.shadeName ||
    v.variantName ||
    v.label ||
    (v.attribute && v.value ? `${v.attribute}: ${v.value}` : v.value);
  const cost = Number(v.costPrice ?? v.cost ?? 0);
  const price = Number(v.price ?? v.salePrice ?? v.sellingPrice ?? 0);
  const originalPrice = Number(v.originalPrice ?? v.mrp ?? v.regularPrice ?? 0);
  const rawStock = v.stock ?? v.quantity ?? v.qty ?? 0;
  const stock =
    typeof rawStock === "number" ? rawStock : parseFloat(String(rawStock)) || 0;
  return {
    ...v,
    id: v.id || v.variantId || `variant_${index}`,
    name,
    sku: v.sku || v.variantSku || "",
    costPrice: cost,
    price: price,
    originalPrice: originalPrice,
    stock: stock,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeInlineVariants(raw: unknown): any[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v, i) => normalizeVariantEntry(v, i)).filter(Boolean);
}

// Prefer subcollection variants; fall back to inline array on the product document.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function resolveProductVariants(
  productData: any,
  subcollection: any[] = [],
): any[] {
  const fromSub = subcollection
    .map((v, i) => normalizeVariantEntry(v, i))
    .filter(Boolean);
  if (fromSub.length > 0) return fromSub;
  return normalizeInlineVariants(
    productData?.variants ??
      productData?.productVariants ??
      productData?.variantList,
  );
}

// Transform ecommerce product to inventory product
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function transformEcommerceProduct(ecomProduct: any): Product {
  return {
    id: ecomProduct.id || uid(),
    name: ecomProduct.name || "Unknown Product",
    sku: ecomProduct.sku || ecomProduct.id || "",
    brand: ecomProduct.brand || "N/A",
    category:
      ecomProduct.categoryName || ecomProduct.category || "Uncategorized",
    imageUrl:
      ecomProduct.image || ecomProduct.thumbnailUrl || ecomProduct.fullImageUrl,
    unit: ecomProduct.unit || "pcs", // Default unit if not specified
    stock: ecomProduct.stock || 0,
    reserved: 0, // Start at 0, will be managed by inventory
    reorderLevel: 10, // Default reorder level
    costPrice: 0, // Leave empty for manual entry - user will add their cost
    sellingPrice: ecomProduct.price || 0, // Current selling price from app
    gstRate: 18, // Default GST rate
    barcode: ecomProduct.barcode,
    vendorId: undefined,
    vendorName: undefined,
    groupId: ecomProduct.id, // For variant grouping if needed
    attributes: ecomProduct.size ? { Size: ecomProduct.size } : undefined,
    expiryTracking: false,
    isInventoryOnly: false, // Products from ecommerce should show in app
    status: "active" as const,
    createdAt: ecomProduct.createdAt || Date.now(),
    updatedAt: ecomProduct.updatedAt || Date.now(),
    // Store MRP for reference (not in original Product type, but we'll use originalPrice field)
    originalPrice: ecomProduct.originalPrice || 0,
  };
}

// Attach live Firestore listeners, or load dummy data in demo mode.
export function initData(): () => void {
  if (!isFirebaseConfigured || !db) {
    useDataStore.getState().loadSeed();
    return () => {};
  }
  const unsubs: (() => void)[] = [];

  // ─────────────────────────────────────────────────────────────
  // ADMIN DASHBOARD - CONTROLLED DATA (Read-only for Inventory)
  // ─────────────────────────────────────────────────────────────

  // Listen to admin products (app-facing products from admin dashboard)
  // Also fetch variants subcollection for each product
  const variantsMap: Record<string, any[]> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let rawAdminProducts: any[] = [];

  const publishAdminProducts = () => {
    const merged = rawAdminProducts.map((p) => {
      const resolved = {
        ...p,
        variants: resolveProductVariants(p, variantsMap[p.id]),
      };
      return applyVariantStockOverrides(resolved);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (useDataStore.getState() as any).setCollection("adminProducts", merged);
  };

  unsubs.push(
    onSnapshot(collection(db!, "products"), (snap) => {
      rawAdminProducts = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      publishAdminProducts();
    }),
  );

  // All variant subcollections (admin dashboard stores variants here)
  unsubs.push(
    onSnapshot(
      collectionGroup(db!, "variants"),
      (snap) => {
        Object.keys(variantsMap).forEach((k) => delete variantsMap[k]);
        snap.docs.forEach((d) => {
          const productId = d.ref.parent.parent?.id;
          if (!productId) return;
          if (!variantsMap[productId]) variantsMap[productId] = [];
          variantsMap[productId].push({ id: d.id, ...d.data() });
        });
        publishAdminProducts();
      },
      (err) =>
        console.error("[variants] collectionGroup listener failed:", err),
    ),
  );

  // Listen to inventory-only products (manual products - never shown in Flutter app)
  unsubs.push(
    onSnapshot(collection(db!, "inventoryProducts"), (snap) => {
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useDataStore.getState().setCollection("inventoryProducts", rows as any);
    }),
  );

  // Listen to admin customers (users collection - app customers from admin dashboard)
  unsubs.push(
    onSnapshot(collection(db!, "users"), (snap) => {
      const adminCustomers = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useDataStore
        .getState()
        .setCollection("adminCustomers", adminCustomers as any);
    }),
  );

  // Listen to admin orders (app orders from admin dashboard)
  unsubs.push(
    onSnapshot(collection(db!, "orders"), (snap) => {
      const adminOrders = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useDataStore.getState().setCollection("adminOrders", adminOrders as any);
    }),
  );

  // ─────────────────────────────────────────────────────────────
  // INVENTORY DASHBOARD - SPECIFIC COLLECTIONS
  // ─────────────────────────────────────────────────────────────

  // Listen to inventory-specific collections
  const inventoryCollections: CollectionName[] = [
    "itemGroups",
    "salons",
    "vendors",
    "stockMovements",
    "purchaseOrders",
    "salesOrders",
    "activityLogs",
  ];

  inventoryCollections.forEach((name) => {
    unsubs.push(
      onSnapshot(collection(db!, name), (snap) => {
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        useDataStore.getState().setCollection(name as any, rows as any);
      }),
    );
  });

  // Listen to settings doc
  unsubs.push(
    onSnapshot(doc(db!, "settings", "app"), (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        useUIStore.getState().setSettings(data as any);
      }
    }),
  );

  useDataStore.setState({ loaded: true });
  return () => unsubs.forEach((u) => u());
}

// Save app settings to Firestore
export async function saveSettings(settings: Record<string, unknown>) {
  if (isFirebaseConfigured && db) {
    const clean = Object.fromEntries(
      Object.entries(settings).filter(([_, v]) => v !== undefined),
    );
    await setDoc(doc(db, "settings", "app"), clean, { merge: true });
  }
  // Also update local store (zustand persists to localStorage too)
  useUIStore.getState().setSettings(settings as any);
}

// Deeply remove undefined properties from objects and arrays so Firestore doesn't throw errors
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function cleanUndefinedDeep(obj: any): any {
  if (obj === null || obj === undefined) {
    return null;
  }
  if (Array.isArray(obj)) {
    return obj.map(cleanUndefinedDeep);
  }
  if (typeof obj === "object") {
    const proto = Object.getPrototypeOf(obj);
    if (proto === null || proto === Object.prototype) {
      const clean: Record<string, any> = {};
      for (const [key, val] of Object.entries(obj)) {
        if (val !== undefined) {
          clean[key] = cleanUndefinedDeep(val);
        }
      }
      return clean;
    }
  }
  return obj;
}

// Generic upsert / delete that target Firestore (live) or the in-memory store (demo).
export async function saveDoc<T extends { id: string }>(
  name: CollectionName,
  item: T,
) {
  if (isFirebaseConfigured && db) {
    const cleanItem = cleanUndefinedDeep(item);
    await setDoc(doc(db, name, item.id), cleanItem, { merge: true });
  } else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cur = (useDataStore.getState() as any)[name] as T[];
    const next = cur.some((x) => x.id === item.id)
      ? cur.map((x) => (x.id === item.id ? item : x))
      : [item, ...cur];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useDataStore.getState().setCollection(name as any, next as any);
  }
}

export async function removeDoc(name: CollectionName, id: string) {
  if (isFirebaseConfigured && db) {
    await deleteDoc(doc(db, name, id));
  } else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cur = (useDataStore.getState() as any)[name] as { id: string }[];
    useDataStore
      .getState()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .setCollection(name as any, cur.filter((x) => x.id !== id) as any);
  }
}

export function logActivity(
  action: string,
  entity: string,
  detail: string,
  entityId?: string,
) {
  const log: ActivityLog = {
    id: uid(),
    action,
    entity,
    detail,
    entityId,
    user: useAuthStore.getState().user?.email ?? "system",
    createdAt: Date.now(),
  };
  void saveDoc("activityLogs", log);
}

// Save payment amount for a sales order to Firestore
export async function saveOrderPayment(
  orderId: string,
  amountPaid: number,
  paymentMethod?: string,
) {
  const now = Date.now();
  const updateData: any = { amountPaid, updatedAt: now };
  if (paymentMethod !== undefined) {
    updateData.paymentMethod = paymentMethod;
  }

  // Save to salesOrders collection
  if (isFirebaseConfigured && db) {
    try {
      // Try updating salesOrders doc first
      await updateDoc(doc(db, "salesOrders", orderId), updateData);
    } catch {
      // If salesOrders doc doesn't exist, create it with merge
      await setDoc(doc(db, "salesOrders", orderId), updateData, {
        merge: true,
      });
    }
  }

  // Also update localStorage for backward compatibility
  try {
    const localPaymentsStr = localStorage.getItem("pc_order_payments");
    const localPayments = localPaymentsStr ? JSON.parse(localPaymentsStr) : {};
    localPayments[orderId] = amountPaid;
    localStorage.setItem("pc_order_payments", JSON.stringify(localPayments));
  } catch {
    /* ignore */
  }

  // Update the local store so UI reflects immediately
  const state = useDataStore.getState() as any;
  const salesOrders = state.salesOrders || [];
  const exists = salesOrders.some((o: any) => o.id === orderId);
  const updatedSO = exists
    ? salesOrders.map((o: any) =>
        o.id === orderId ? { ...o, ...updateData } : o,
      )
    : [{ id: orderId, ...updateData }, ...salesOrders];
  state.setCollection("salesOrders", updatedSO);

  // Also update adminOrders in local state
  const adminOrders = state.adminOrders || [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updatedAO = adminOrders.map((o: any) =>
    o.id === orderId ? { ...o, ...updateData } : o,
  );
  state.setCollection("adminOrders", updatedAO);

  const logDetail = paymentMethod
    ? `Amount paid: ₹${amountPaid} · Mode: ${paymentMethod}`
    : `Amount paid: ₹${amountPaid}`;
  logActivity("Payment updated", "salesOrder", logDetail, orderId);
}

// Save delivery date (expectedDelivery or deliveredAt) for a sales order to Firestore and local state
export async function saveOrderDeliveryDate(
  orderId: string,
  deliveryData: {
    expectedDelivery?: number | null;
    deliveredAt?: number | null;
  },
  orderNo?: string,
) {
  const now = Date.now();
  const updateData: any = { updatedAt: now, ...deliveryData };

  // Save to salesOrders collection
  if (isFirebaseConfigured && db) {
    try {
      await updateDoc(doc(db, "salesOrders", orderId), updateData);
    } catch {
      await setDoc(doc(db, "salesOrders", orderId), updateData, {
        merge: true,
      });
    }
    // Also try updating orders collection if app order
    try {
      await updateDoc(doc(db, "orders", orderId), updateData);
    } catch {
      /* ignore */
    }
  }

  // Update the local store so UI reflects immediately
  const state = useDataStore.getState() as any;
  const salesOrders = state.salesOrders || [];
  const exists = salesOrders.some((o: any) => o.id === orderId);
  const updatedSO = exists
    ? salesOrders.map((o: any) =>
        o.id === orderId ? { ...o, ...updateData } : o,
      )
    : [{ id: orderId, ...updateData }, ...salesOrders];
  state.setCollection("salesOrders", updatedSO);

  // Also update adminOrders in local state
  const adminOrders = state.adminOrders || [];
  const updatedAO = adminOrders.map((o: any) =>
    o.id === orderId ? { ...o, ...updateData } : o,
  );
  state.setCollection("adminOrders", updatedAO);

  const targetDateStr = deliveryData.expectedDelivery
    ? `Expected: ${new Date(deliveryData.expectedDelivery).toLocaleDateString()}`
    : deliveryData.deliveredAt
      ? `Delivered: ${new Date(deliveryData.deliveredAt).toLocaleDateString()}`
      : "Cleared";

  logActivity(
    "Delivery date updated",
    "salesOrder",
    `${orderNo || orderId} → ${targetDateStr}`,
    orderId,
  );
}

// Save payment amount for a purchase order to Firestore
export async function savePOPayment(poId: string, amountPaid: number) {
  if (isFirebaseConfigured && db) {
    try {
      await updateDoc(doc(db, "purchaseOrders", poId), { amountPaid });
    } catch {
      await setDoc(
        doc(db, "purchaseOrders", poId),
        { amountPaid },
        { merge: true },
      );
    }
  }

  // Also update localStorage for backward compatibility
  try {
    const localPaymentsStr = localStorage.getItem("pc_po_payments");
    const localPayments = localPaymentsStr ? JSON.parse(localPaymentsStr) : {};
    localPayments[poId] = amountPaid;
    localStorage.setItem("pc_po_payments", JSON.stringify(localPayments));
  } catch {
    /* ignore */
  }

  // Update local store
  const purchaseOrders = useDataStore.getState().purchaseOrders;
  const updated = purchaseOrders.map((po) =>
    po.id === poId ? { ...po, amountPaid } : po,
  );
  useDataStore.getState().setCollection("purchaseOrders", updated);

  logActivity(
    "PO payment updated",
    "purchaseOrder",
    `Amount paid: ₹${amountPaid}`,
    poId,
  );
}

// ---- Business operations -------------------------------------------------

export async function createSalesOrder(o: SalesOrder) {
  const orderWithUpdate = {
    ...o,
    updatedAt: o.updatedAt || o.createdAt || Date.now(),
  };
  await saveDoc("salesOrders", orderWithUpdate);
  const salon = useDataStore.getState().salons.find((s) => s.id === o.salonId);
  if (salon) {
    await saveDoc("salons", {
      ...salon,
      totalPurchases: salon.totalPurchases + o.total,
      outstanding:
        salon.outstanding + (o.paymentStatus === "Paid" ? 0 : o.total),
    });
  }
  logActivity(
    "Created order",
    "salesOrder",
    `${o.channel} order · ${o.salonName} · ${inr(o.total)}`,
    o.orderNo,
  );
}

export async function setOrderStatus(order: SalesOrder, status: SalesStatus) {
  const now = Date.now();
  const DECREMENTED_STATUSES = ["Delivered"];

  const channel = order.channel || (order as any).source || "manual";
  const isAppOrder =
    channel === "app" ||
    String(order.orderNo || "").startsWith("PC") ||
    String(order.id || "").startsWith("PC");

  const isDecremented = DECREMENTED_STATUSES.includes(status);
  const state = useDataStore.getState() as any;

  if (isFirebaseConfigured && db) {
    const orderRef = doc(db, "salesOrders", order.id);
    const appOrderRef = isAppOrder ? doc(db, "orders", order.id) : null;

    // Resolve products from current store.
    const productLines = (order.lines || []).map((line: any) => {
      const separator = line.productId.includes("::") ? "::" : "__";

      const [productId, variantId] = line.productId.split(separator);

      const product =
        (state.adminProducts || []).find((p: any) => p.id === productId) ||
        (state.inventoryProducts || []).find((p: any) => p.id === productId);

      if (!product) {
        throw new Error(`Product not found for order line: ${line.productId}`);
      }

      const collectionName =
        product.isInventoryOnly || product.source === "manual"
          ? "inventoryProducts"
          : "products";

      return {
        line,
        product,
        productId,
        variantId,
        productRef: doc(db, collectionName, productId),
        variantRef: variantId
          ? doc(db, collectionName, productId, "variants", variantId)
          : null,
      };
    });

    const movementRefs = productLines.map(() =>
      doc(collection(db, "stockMovements")),
    );

    let finalStamp: any = {};
    let actualStatus = status;

    await runTransaction(db, async (transaction) => {
      // Read order documents first.
      const orderSnap = await transaction.get(orderRef);
      const appOrderSnap = appOrderRef
        ? await transaction.get(appOrderRef)
        : null;

      const savedSalesOrder = orderSnap.exists() ? orderSnap.data() : null;
      const savedAppOrder = appOrderSnap?.exists() ? appOrderSnap.data() : null;
      // Prefer persisted data, with app-order status/flag as fallback when
      // the sales-order record is absent or hasn't got inventory metadata yet.
      const latestOrder = {
        ...order,
        ...(savedAppOrder || {}),
        ...(savedSalesOrder || {}),
      };

      // Always use the latest saved order lines.
// Never adjust stock using stale order lines from the UI.
const latestLines = latestOrder.lines || [];

const productLines = latestLines.map((line: any) => {
  const separator = line.productId.includes("::") ? "::" : "__";
  const [productId, variantId] = line.productId.split(separator);

  const product =
    (state.adminProducts || []).find((p: any) => p.id === productId) ||
    (state.inventoryProducts || []).find((p: any) => p.id === productId);

  if (!product) {
    throw new Error(`Product not found for order line: ${line.productId}`);
  }

  const collectionName =
    product.isInventoryOnly || product.source === "manual"
      ? "inventoryProducts"
      : "products";

  return {
    line,
    product,
    productId,
    variantId,
    productRef: doc(db, collectionName, productId),
    variantRef: variantId
      ? doc(db, collectionName, productId, "variants", variantId)
      : null,
  };
});

const movementRefs = productLines.map(() =>
  doc(collection(db, "stockMovements")),
);

      // Read every product and variant before writing.
      const productSnapshots = new Map<string, any>();
      const variantSnapshots = new Map<string, any>();

      for (const item of productLines) {
        if (!productSnapshots.has(item.productRef.path)) {
          productSnapshots.set(
            item.productRef.path,
            await transaction.get(item.productRef),
          );
        }

        if (item.variantRef && !variantSnapshots.has(item.variantRef.path)) {
          variantSnapshots.set(
            item.variantRef.path,
            await transaction.get(item.variantRef),
          );
        }
      }

      // Use persisted inventory state as the source of truth.
const wasDecremented =
  savedSalesOrder?.inventoryReduced === true ||
  savedAppOrder?.inventoryReduced === true ||
  (
    savedSalesOrder?.inventoryReduced == null &&
    savedAppOrder?.inventoryReduced == null &&
    (
      savedSalesOrder?.status === "Delivered" ||
      savedAppOrder?.status === "Delivered" ||
      savedSalesOrder?.inventoryStatus === "Delivered" ||
      savedAppOrder?.orderStatus === "Delivered"
    )
  );

const shouldChangeStock = wasDecremented !== isDecremented;

      // Keep timestamps from the latest saved order.
      finalStamp = {
        updatedAt: now,
        inventoryReduced: isDecremented,
      };

      if (status === "Packed" && !latestOrder.packedAt) {
        finalStamp.packedAt = now;
      }

      if (status === "Delivered" && !latestOrder.deliveredAt) {
        finalStamp.deliveredAt = now;
      }

      if (status === "Cancelled" && !latestOrder.cancelledAt) {
        finalStamp.cancelledAt = now;
      }

      if (status === "Returned" && !latestOrder.returnedAt) {
        finalStamp.returnedAt = now;
      }

      actualStatus = status;

      // Nothing to adjust if the order was already delivered
      // or was already in a non-delivered state.
      if (shouldChangeStock) {
        const stockTotals = new Map<string, number>();
        const stockUpdates = new Map<string, any>();

        for (const item of productLines) {
          const productSnap = productSnapshots.get(item.productRef.path);

          if (!productSnap?.exists()) {
            throw new Error(`Firebase product not found: ${item.product.name}`);
          }

          const productData = productSnap.data();
          const qty = Number(item.line.qty);

          if (!Number.isFinite(qty) || qty <= 0) {
            throw new Error(`Invalid quantity for ${item.product.name}`);
          }

          const stockRef = item.variantRef || item.productRef;

          const stockKey = item.variantRef
            ? item.variantRef.path
            : item.variantId
              ? `${item.productRef.path}::${item.variantId}`
              : item.productRef.path;

          let stockData = productData;

          if (item.variantRef) {
            const variantSnap = variantSnapshots.get(item.variantRef.path);

            if (variantSnap?.exists()) {
              stockData = variantSnap.data();
            } else {
              // Variant may be stored inline in the product document.
              const inlineVariants =
                productData.variants ||
                productData.productVariants ||
                productData.variantList ||
                [];

              const inlineVariant = inlineVariants.find(
                (v: any) => String(v.id || v.variantId) === item.variantId,
              );

              if (!inlineVariant) {
                throw new Error(`Variant not found: ${item.variantId}`);
              }

              stockData = inlineVariant;
            }
          }

          const currentStock = Number(
            stockData.stock ?? stockData.quantity ?? stockData.qty ?? 0,
          );

          if (!Number.isFinite(currentStock) || currentStock < 0) {
            throw new Error(`Invalid stock for ${item.product.name}`);
          }

          const previousBalance = stockTotals.has(stockKey)
            ? stockTotals.get(stockKey)!
            : currentStock;

          const change = isDecremented ? -qty : qty;
          const newStock = previousBalance + change;

          if (!Number.isFinite(newStock) || newStock < 0) {
            throw new Error(
              `Insufficient or invalid stock for ${item.product.name}. ` +
                `Available: ${previousBalance}, required: ${qty}`,
            );
          }

          stockTotals.set(stockKey, newStock);

          if (item.variantId) {
            const variantSnap = variantSnapshots.get(item.variantRef!.path);

            if (variantSnap?.exists()) {
              stockUpdates.set(stockKey, {
                ref: item.variantRef,
                data: {
                  stock: newStock,
                  quantity: newStock,
                  qty: newStock,
                  updatedAt: now,
                },
              });
            } else {
              // Inline variant update is grouped per product.
              const productKey = item.productRef.path;
              const existingUpdate = stockUpdates.get(productKey) || {
                ref: item.productRef,
                data: { ...productData },
              };

              const variants = [
                ...(existingUpdate.data.variants ||
                  existingUpdate.data.productVariants ||
                  existingUpdate.data.variantList ||
                  []),
              ];

              const index = variants.findIndex(
                (v: any) => String(v.id || v.variantId) === item.variantId,
              );

              if (index >= 0) {
                variants[index] = {
                  ...variants[index],
                  stock: newStock,
                  quantity: newStock,
                  qty: newStock,
                };
              }

              existingUpdate.data.variants = variants;
              existingUpdate.data.updatedAt = now;
              stockUpdates.set(productKey, existingUpdate);
            }
          } else {
            stockUpdates.set(stockKey, {
              ref: item.productRef,
              data: {
                stock: newStock,
                quantity: newStock,
                qty: newStock,
                updatedAt: now,
              },
            });
          }

          const movementRef = movementRefs[productLines.indexOf(item)];

          transaction.set(movementRef, {
            id: movementRef.id,
            productId: item.variantId
              ? `${item.productId}__${item.variantId}`
              : item.productId,
            productName: item.variantId
              ? `${item.product.name} - ${item.variantId}`
              : item.product.name,
            type: isDecremented
              ? "out"
              : status === "Returned"
                ? "return"
                : "in",
            qty: change,
            reason: isDecremented
              ? `Sale (Order ${order.orderNo})`
              : status === "Returned"
                ? `Customer return (Order ${order.orderNo})`
                : `Order reverted to ${status} (Order ${order.orderNo})`,
            balanceAfter: newStock,
            createdAt: now,
          });
        }

        // Apply aggregated stock writes.
        for (const update of stockUpdates.values()) {
          transaction.set(update.ref, update.data, { merge: true });
        }
      }

      transaction.set(
        orderRef,
        {
          status: actualStatus,
          inventoryStatus: actualStatus,
          ...finalStamp,
        },
        { merge: true },
      );

      if (appOrderRef) {
        transaction.set(
          appOrderRef,
          {
            status: actualStatus,
            orderStatus: actualStatus,
            updatedAt: now,
            inventoryReduced: isDecremented,
          },
          { merge: true },
        );
      }
    });

    // Firestore listeners refresh products and variants.
    // Do not save stock values into browser LocalStorage here.
  } else {
    // Demo mode.
    const latestOrder =
      (state.salesOrders || []).find((o: any) => o.id === order.id) || order;

    const wasDecremented =
      latestOrder.inventoryReduced === true ||
      DECREMENTED_STATUSES.includes(latestOrder.status);

    if (isDecremented && !wasDecremented) {
      for (const line of order.lines || []) {
        const separator = line.productId.includes("::") ? "::" : "__";

        const [productId, variantId] = line.productId.split(separator);

        const product =
          (state.adminProducts || []).find((p: any) => p.id === productId) ||
          (state.inventoryProducts || []).find((p: any) => p.id === productId);

        if (!product) continue;

        await adjustStock(
          product,
          "out",
          -line.qty,
          `Sale (Order ${order.orderNo})`,
          variantId,
        );
      }
    } else if (!isDecremented && wasDecremented) {
      const type: MovementType = status === "Returned" ? "return" : "in";

      const reason =
        status === "Returned"
          ? `Customer return (Order ${order.orderNo})`
          : `Order reverted to ${status} (Order ${order.orderNo})`;

      for (const line of order.lines || []) {
        const separator = line.productId.includes("::") ? "::" : "__";

        const [productId, variantId] = line.productId.split(separator);

        const product =
          (state.adminProducts || []).find((p: any) => p.id === productId) ||
          (state.inventoryProducts || []).find((p: any) => p.id === productId);

        if (!product) continue;

        await adjustStock(product, type, line.qty, reason, variantId);
      }
    }

    finalStamp = {
      updatedAt: now,
      inventoryReduced: isDecremented,
    };
  }

  // Update local UI after backend success.
  const latestState = useDataStore.getState() as any;
  const salesOrders = latestState.salesOrders || [];

  const updatedSO = salesOrders.some((o: any) => o.id === order.id)
    ? salesOrders.map((o: any) =>
        o.id === order.id
          ? {
              ...o,
              status: actualStatus,
              inventoryStatus: actualStatus,
              ...finalStamp,
            }
          : o,
      )
    : [
        {
          ...order,
          status: actualStatus,
          inventoryStatus: actualStatus,
          ...finalStamp,
        },
        ...salesOrders,
      ];

  latestState.setCollection("salesOrders", updatedSO);

  if (isAppOrder) {
    const adminOrders = latestState.adminOrders || [];

    latestState.setCollection(
      "adminOrders",
      adminOrders.map((o: any) =>
        o.id === order.id
          ? {
              ...o,
              status: actualStatus,
              orderStatus: actualStatus,
              ...finalStamp,
            }
          : o,
      ),
    );
  }

  logActivity(
    "Order status",
    "salesOrder",
    `${order.orderNo} → ${actualStatus}`,
    order.orderNo,
  );
}

async function updateStockTransaction(
  collectionName: string,
  productId: string,
  qty: number,
) {
  if (!Number.isFinite(qty) || qty === 0) {
    throw new Error("Stock change must be a valid non-zero number.");
  }

  if (!db) {
    throw new Error("Firebase is not configured.");
  }

  const productRef = doc(db, collectionName, productId);

  return runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(productRef);

    if (!snapshot.exists()) {
      throw new Error("Product not found in Firebase.");
    }

    const productData = snapshot.data();

    const currentStock = Number(
      productData.stock ?? productData.quantity ?? productData.qty ?? 0,
    );

    if (!Number.isFinite(currentStock) || currentStock < 0) {
      throw new Error("Invalid current stock.");
    }

    const newStock = currentStock + qty;

    if (!Number.isFinite(newStock) || newStock < 0) {
      throw new Error("Invalid stock calculation or insufficient stock.");
    }

    transaction.update(productRef, {
      stock: newStock,
      quantity: newStock,
      qty: newStock,
      updatedAt: Date.now(),
    });

    return newStock;
  });
}

export async function adjustStock(
  product: Product,
  type: MovementType,
  signedQty: number,
  reason: string,
  variantId?: string,
) {
  const qty = Number(signedQty);

  if (!Number.isFinite(qty) || qty === 0) {
    throw new Error("Stock quantity must be a valid non-zero number.");
  }

  const state = useDataStore.getState() as any;

  const latestProduct =
    (state.adminProducts || []).find((p: any) => p.id === product.id) ||
    (state.inventoryProducts || []).find((p: any) => p.id === product.id) ||
    (state.products || []).find((p: any) => p.id === product.id) ||
    product;

  if (isFirebaseConfigured && db) {
    const collectionName =
      latestProduct.isInventoryOnly || latestProduct.source === "manual"
        ? "inventoryProducts"
        : "products";

    const productRef = doc(db, collectionName, product.id);
    const movementRef = doc(db, "stockMovements", uid());

    let newStock = 0;
    let productName = product.name;
    let movementProductId = product.id;
    let movementProductName = product.name;

    await runTransaction(db, async (transaction) => {
      const productSnap = await transaction.get(productRef);

      if (!productSnap.exists()) {
        throw new Error(`Product not found: ${product.name}`);
      }

      const data = productSnap.data();
      productName = data.name || product.name;

      if (variantId) {
        const variantRef = doc(
          db,
          collectionName,
          product.id,
          "variants",
          variantId,
        );

        const variantSnap = await transaction.get(variantRef);

        const inlineVariants =
          data.variants || data.productVariants || data.variantList || [];

        const inlineIndex = inlineVariants.findIndex(
          (v: any) => String(v.id || v.variantId) === variantId,
        );

        const isSubcollectionVariant = variantSnap.exists();

        const variantData = isSubcollectionVariant
          ? variantSnap.data()
          : inlineIndex >= 0
            ? inlineVariants[inlineIndex]
            : null;

        if (!variantData) {
          throw new Error(`Product variant was not found: ${variantId}`);
        }

        const currentStock = Number(
          variantData.stock ?? variantData.quantity ?? variantData.qty ?? 0,
        );

        if (!Number.isFinite(currentStock)) {
          throw new Error(`Invalid current stock for variant ${variantId}`);
        }

        newStock = currentStock + qty;

        if (!Number.isFinite(newStock) || newStock < 0) {
          throw new Error(
            `Insufficient stock. Available stock: ${currentStock}`,
          );
        }

        const stockPayload = {
          stock: newStock,
          quantity: newStock,
          qty: newStock,
          updatedAt: Date.now(),
        };

        if (isSubcollectionVariant) {
          // Variant is stored in its own Firestore document.
          transaction.update(variantRef, stockPayload);
        } else {
          // Variant is stored inside the product document.
          const updatedVariants = inlineVariants.map((v: any, index: number) =>
            index === inlineIndex
              ? {
                  ...v,
                  ...stockPayload,
                }
              : v,
          );

          const variantField = Array.isArray(data.variants)
            ? "variants"
            : Array.isArray(data.productVariants)
              ? "productVariants"
              : "variantList";

          transaction.update(productRef, {
            [variantField]: updatedVariants,
            updatedAt: Date.now(),
          });
        }

        movementProductId = `${product.id}__${variantId}`;

        movementProductName = `${productName} - ${
          variantData.name || variantData.shadeName || variantId
        }`;
      } else {
        const currentStock = Number(
          data.stock ?? data.quantity ?? data.qty ?? 0,
        );

        newStock = currentStock + qty;

        if (!Number.isFinite(currentStock)) {
          throw new Error("Current stock is invalid.");
        }

        if (!Number.isFinite(newStock)) {
          throw new Error("Calculated stock is invalid.");
        }

        if (newStock < 0) {
          throw new Error(
            `Insufficient stock. Available stock: ${currentStock}`,
          );
        }
        transaction.update(productRef, {
          stock: newStock,
          quantity: newStock,
          qty: newStock,
          updatedAt: Date.now(),
        });
      }

      transaction.set(movementRef, {
        id: movementRef.id,
        productId: movementProductId,
        productName: movementProductName,
        type,
        qty,
        reason,
        balanceAfter: newStock,
        createdAt: Date.now(),
      });
    });
    // Update local UI state after Firebase transaction succeeds.
    const updatedStock = {
      stock: newStock,
      quantity: newStock,
      qty: newStock,
    };

    if (variantId) {
      if (collectionName === "products") {
        state.setCollection(
          "adminProducts",
          (state.adminProducts || []).map((p: any) =>
            p.id === product.id
              ? {
                  ...p,
                  variants: (p.variants || []).map((v: any) =>
                    String(v.id || v.variantId) === variantId
                      ? { ...v, ...updatedStock }
                      : v,
                  ),
                }
              : p,
          ),
        );
      } else {
        state.setCollection(
          "inventoryProducts",
          (state.inventoryProducts || []).map((p: any) =>
            p.id === product.id
              ? {
                  ...p,
                  variants: (p.variants || []).map((v: any) =>
                    String(v.id || v.variantId) === variantId
                      ? { ...v, ...updatedStock }
                      : v,
                  ),
                }
              : p,
          ),
        );
      }
    } else if (collectionName === "products") {
      state.setCollection(
        "adminProducts",
        (state.adminProducts || []).map((p: any) =>
          p.id === product.id ? { ...p, ...updatedStock } : p,
        ),
      );
    } else {
      state.setCollection(
        "inventoryProducts",
        (state.inventoryProducts || []).map((p: any) =>
          p.id === product.id ? { ...p, ...updatedStock } : p,
        ),
      );
    }

    logActivity(
      "Stock adjustment",
      variantId ? "variant" : "product",
      `${product.sku}: ${qty > 0 ? "+" : ""}${qty} (${reason})`,
      product.sku,
    );

    return;
  }

  // Local/demo mode
  if (variantId) {
    const variant = (latestProduct.variants || []).find(
      (v: any) => String(v.id || v.variantId) === variantId,
    );

    if (!variant) {
      throw new Error("Product variant was not found.");
    }

    const currentStock = Number(
      variant.stock ?? variant.quantity ?? variant.qty ?? 0,
    );

   const newStock = currentStock + qty;

if (!Number.isFinite(currentStock) || currentStock < 0) {
  throw new Error("Current variant stock is invalid.");
}

if (!Number.isFinite(newStock) || newStock < 0) {
  throw new Error("Insufficient or invalid variant stock.");
}

    await updateVariantField(
      product.id,
      variantId,
      "stock",
      newStock,
      variant.name,
    );

    return;
  }

  const currentStock = Number(
    latestProduct.stock ?? latestProduct.quantity ?? latestProduct.qty ?? 0,
  );

 const newStock = currentStock + qty;

if (!Number.isFinite(currentStock) || currentStock < 0) {
  throw new Error("Current product stock is invalid.");
}

if (!Number.isFinite(newStock) || newStock < 0) {
  throw new Error("Insufficient or invalid product stock.");
}
  if (latestProduct.isInventoryOnly || latestProduct.source === "manual") {
    await saveInventoryProduct({
      ...latestProduct,
      stock: newStock,
      quantity: newStock,
      qty: newStock,
    });
  } else {
    await updateProductField(latestProduct.id, "stock", newStock);
  }
}

export async function receivePurchase(
  po: PurchaseOrder,
  receipts: Record<string, number>,
) {
  const state = useDataStore.getState() as any;

  // Find products from the latest available store data.
  const allProducts = [
    ...(state.adminProducts || []),
    ...(state.inventoryProducts || []),
    ...(state.products || []),
  ];

  const productMap = new Map<string, any>();

  allProducts.forEach((p: any) => {
    if (!productMap.has(p.id)) productMap.set(p.id, p);
  });

  // Firebase mode: update stock, movements and PO together.
  if (isFirebaseConfigured && db) {
    const poRef = doc(db, "purchaseOrders", po.id);

    await runTransaction(db, async (transaction) => {
      const poSnap = await transaction.get(poRef);

      if (!poSnap.exists()) {
        throw new Error("Purchase order not found.");
      }

      const latestPO = {
        ...poSnap.data(),
        id: poSnap.id,
      } as PurchaseOrder;

      const remainingByProduct: Record<string, number> = {};
      const actualByProduct: Record<string, number> = {};

      const updatedLines = latestPO.lines.map((line) => {
        const requested = Math.max(0, Number(receipts[line.productId]) || 0);

        const alreadyAllocated = remainingByProduct[line.productId] || 0;

        const remaining = Math.max(0, line.qty - line.received);

        const availableRequest = Math.max(0, requested - alreadyAllocated);

        const actual = Math.min(availableRequest, remaining);

        remainingByProduct[line.productId] = alreadyAllocated + actual;

        actualByProduct[line.productId] =
          (actualByProduct[line.productId] || 0) + actual;

        return {
          ...line,
          received: line.received + actual,
        };
      });

      const updates: {
        product: any;
        productRef: any;
        movementRef: any;
        newStock: number;
        add: number;
      }[] = [];

      // Read every product before writing anything.
      for (const [productId, add] of Object.entries(actualByProduct)) {
        if (add <= 0) continue;

        const product = productMap.get(productId);

        if (!product) {
          throw new Error(`Product not found: ${productId}`);
        }

        const inventoryOnly =
          product.isInventoryOnly || product.source === "manual";

        const collectionName = inventoryOnly ? "inventoryProducts" : "products";

        const productRef = doc(db, collectionName, productId);
        const productSnap = await transaction.get(productRef);

        if (!productSnap.exists()) {
          throw new Error(`Firebase product not found: ${product.name}`);
        }

        const latestProduct = productSnap.data();

        const currentStock = Number(
          latestProduct.stock ??
            latestProduct.quantity ??
            latestProduct.qty ??
            0,
        );

        const newStock = currentStock + add;

        if (
          !Number.isFinite(currentStock) ||
          !Number.isFinite(newStock) ||
          currentStock < 0
        ) {
          throw new Error(`Invalid stock value for ${product.name}`);
        }

        updates.push({
          product: {
            ...latestProduct,
            id: productId,
          },
          productRef,
          movementRef: doc(collection(db, "stockMovements")),
          newStock,
          add,
        });
      }

      // All reads are complete. Now write stock and movements.
      for (const update of updates) {
        transaction.update(update.productRef, {
          stock: update.newStock,
          quantity: update.newStock,
          qty: update.newStock,
          updatedAt: Date.now(),
        });

        transaction.set(update.movementRef, {
          id: update.movementRef.id,
          productId: update.product.id,
          productName: update.product.name,
          type: "in",
          qty: update.add,
          reason: "PO receipt",
          refNo: latestPO.poNo,
          balanceAfter: update.newStock,
          createdAt: Date.now(),
        });
      }

      const fully = updatedLines.every((line) => line.received >= line.qty);

      const some = updatedLines.some((line) => line.received > 0);

      const status: PurchaseOrder["status"] = fully
        ? "Received"
        : some
          ? "Partial"
          : latestPO.status;

      transaction.set(
        poRef,
        {
          lines: updatedLines,
          status,
          updatedAt: Date.now(),
        },
        { merge: true },
      );
    });
  } else {
    // Demo mode: process each product once.
    const totals: Record<string, number> = {};

    const remainingByProduct: Record<string, number> = {};

    const updatedLines = po.lines.map((line) => {
      const requested = Math.max(0, Number(receipts[line.productId]) || 0);

      const allocated = remainingByProduct[line.productId] || 0;

      const remaining = Math.max(0, line.qty - line.received);

      const actual = Math.min(Math.max(0, requested - allocated), remaining);

      remainingByProduct[line.productId] = allocated + actual;

      totals[line.productId] = (totals[line.productId] || 0) + actual;

      return {
        ...line,
        received: line.received + actual,
      };
    });

    for (const [productId, add] of Object.entries(totals)) {
      if (add <= 0) continue;

      const product = productMap.get(productId);

      if (!product) {
        throw new Error(`Product not found: ${productId}`);
      }

      await adjustStock(product, "in", add, `PO receipt (${po.poNo})`);
    }

    const fully = updatedLines.every((line) => line.received >= line.qty);

    const some = updatedLines.some((line) => line.received > 0);

    const status: PurchaseOrder["status"] = fully
      ? "Received"
      : some
        ? "Partial"
        : po.status;

    await saveDoc("purchaseOrders", {
      ...po,
      lines: updatedLines,
      status,
    });
  }

  logActivity(
    "Received PO",
    "purchaseOrder",
    `${po.poNo} — stock receipt processed`,
    po.poNo,
  );
}

export async function updateOrderPricing(
  order: SalesOrder,
  lines: OrderLine[],
  updateMaster: boolean,
  extras?: {
    extraCharges?: { id: string; label: string; amount: number }[];
    invoiceNote?: string;
    deliveryEnabled?: boolean;
    detailFields?: DetailFieldsConfig;

    // Emergency delivery fields
    deliveryType?: "standard" | "emergency";
    isEmergency?: boolean;
    emergencyFee?: number;
  },
) {
  const extraCharges = extras?.extraCharges ?? order.extraCharges ?? [];
  const totals = orderTotals(lines, extraCharges);

  const items = lines.map((l) => ({
    productId: l.productId,
    id: l.productId,
    name: l.name,
    title: l.name,
    productName: l.name,
    sku: l.sku,
    qty: l.qty,
    quantity: l.qty,
    price: l.price,
    unitPrice: l.price,
    cost: l.cost,
    costPrice: l.cost,
    gstRate: l.gstRate,
    gstPercent: l.gstRate,
    gst: l.gstRate,
    discount: l.discount,
  }));

  const updatedOrder = {
    ...order,
    lines,
    items,
    ...totals,
    extraCharges,

    deliveryEnabled:
      extras?.deliveryEnabled !== undefined
        ? extras.deliveryEnabled
        : (order.deliveryEnabled ?? false),

    detailFields: extras?.detailFields ?? order.detailFields ?? null,

    invoiceNote: extras?.invoiceNote ?? order.invoiceNote ?? "",

    // Emergency delivery settings
    deliveryType: extras?.deliveryType ?? order.deliveryType ?? "standard",

    isEmergency: extras?.isEmergency ?? order.isEmergency ?? false,

    emergencyFee: extras?.emergencyFee ?? order.emergencyFee ?? 0,

    updatedAt: Date.now(),
  };
  await saveDoc("salesOrders", updatedOrder);

  // If this order already reduced inventory (e.g. Delivered), reconcile stock
  // when invoice/order quantities are edited. Only apply the quantity delta,
  // never the full new quantity, so saving unchanged lines won't deduct twice.
  const orderAlreadyReducedInventory =
    order.inventoryReduced === true || order.status === "Delivered";

  if (orderAlreadyReducedInventory) {
    const previousLines = order.lines || [];
    const nextLines = lines || [];
    const quantityByProduct = new Map<string, { oldQty: number; newQty: number }>();

    for (const line of previousLines) {
      const key = String(line.productId);
      const entry = quantityByProduct.get(key) || { oldQty: 0, newQty: 0 };
      entry.oldQty += Number(line.qty) || 0;
      quantityByProduct.set(key, entry);
    }

    for (const line of nextLines) {
      const key = String(line.productId);
      const entry = quantityByProduct.get(key) || { oldQty: 0, newQty: 0 };
      entry.newQty += Number(line.qty) || 0;
      quantityByProduct.set(key, entry);
    }

    const currentState = useDataStore.getState() as any;
    for (const [fullProductId, quantities] of quantityByProduct) {
      const delta = quantities.newQty - quantities.oldQty;
      if (!delta) continue;

      const separator = fullProductId.includes("::") ? "::" : "__";
      const [productId, variantId] = fullProductId.split(separator);
      const product =
        (currentState.adminProducts || []).find((item: any) => item.id === productId) ||
        (currentState.inventoryProducts || []).find((item: any) => item.id === productId) ||
        (currentState.products || []).find((item: any) => item.id === productId);

      if (!product) {
        throw new Error(`Product not found while reconciling delivered order quantity: ${productId}`);
      }

      // Delivered quantity increased: deduct the additional units.
      // Delivered quantity decreased: return the removed units to stock.
      await adjustStock(
        product,
        delta > 0 ? "out" : "in",
        Math.abs(delta),
        `Delivered order quantity edited (${order.orderNo || order.id})`,
        variantId || undefined,
      );
    }
  }

  // Update the local store so UI reflects immediately
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = useDataStore.getState() as any;
  const salesOrders = state.salesOrders || [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updatedSO = salesOrders.map((o: any) =>
    o.id === order.id ? { ...o, ...updatedOrder } : o,
  );
  state.setCollection("salesOrders", updatedSO);

  // Also update adminOrders in local state
  const adminOrders = state.adminOrders || [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updatedAO = adminOrders.map((o: any) =>
    o.id === order.id ? { ...o, ...updatedOrder } : o,
  );
  state.setCollection("adminOrders", updatedAO);

  if (updateMaster) {
    for (const l of lines) {
      const [pId, vId] = l.productId.split("__");

      if (vId) {
        // Variant product: update variant's price and cost
        // Let's find the product in adminProducts
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const adminProd = (
          (useDataStore.getState() as any).adminProducts || []
        ).find((x: any) => x.id === pId);
        if (adminProd) {
          const variant = (adminProd.variants || []).find(
            (v: any) => v.id === vId,
          );
          if (variant) {
            const variantPrice = variant.price ?? variant.sellingPrice ?? 0;
            const variantCost = variant.costPrice ?? variant.cost ?? 0;
            if (Number(variantPrice) !== l.price) {
              await updateVariantField(pId, vId, "price", l.price);
            }
            if (Number(variantCost) !== l.cost) {
              await updateVariantField(pId, vId, "costPrice", l.cost);
            }
          }
          continue;
        }

        // Let's find the product in inventoryProducts
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const invProd = (
          (useDataStore.getState() as any).inventoryProducts || []
        ).find((x: any) => x.id === pId);
        if (invProd) {
          const variants = invProd.variants || [];
          const updatedVariants = variants.map((v: any) => {
            if (v.id === vId) {
              return {
                ...v,
                price: l.price,
                costPrice: l.cost,
                cost: l.cost,
                sellingPrice: l.price,
              };
            }
            return v;
          });
          await saveInventoryProduct({
            ...invProd,
            variants: updatedVariants,
            updatedAt: Date.now(),
          });
        }
      } else {
        // Simple product: update simple product's price and cost
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const adminProd = (
          (useDataStore.getState() as any).adminProducts || []
        ).find((x: any) => x.id === pId);
        if (adminProd) {
          if (
            Number(adminProd.sellingPrice ?? 0) !== l.price ||
            Number(adminProd.costPrice ?? 0) !== l.cost
          ) {
            await updateProductField(pId, "sellingPrice", l.price);
            await updateProductField(pId, "costPrice", l.cost);
          }
          continue;
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const invProd = (
          (useDataStore.getState() as any).inventoryProducts || []
        ).find((x: any) => x.id === pId);
        if (invProd) {
          if (
            Number(invProd.sellingPrice ?? 0) !== l.price ||
            Number(invProd.costPrice ?? 0) !== l.cost
          ) {
            await updateInventoryProductField(pId, "sellingPrice", l.price);
            await updateInventoryProductField(pId, "costPrice", l.cost);
          }
        }
      }
    }
  }
  logActivity(
    "Edited invoice",
    "salesOrder",
    `${order.orderNo} updated${updateMaster ? " + product master updated" : ""}`,
    order.orderNo,
  );
}

// ─── App Customers & Orders (Controlled by Admin Dashboard) ────────────

// Get all app customers (from users collection)
export function getAppCustomers() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (useDataStore.getState() as any).customers || [];
}

// Get all app orders (from orders collection)
export function getAppOrders() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (useDataStore.getState() as any).appOrders || [];
}

// Get a specific app customer by ID
export function getAppCustomerById(customerId: string) {
  const customers = getAppCustomers();
  return customers.find((c: any) => c.id === customerId);
}

// Get a specific app order by ID
export function getAppOrderById(orderId: string) {
  const orders = getAppOrders();
  return orders.find((o: any) => o.id === orderId);
}

// Get orders for a specific customer
export function getAppOrdersByCustomer(customerId: string) {
  const orders = getAppOrders();
  return orders.filter(
    (o: any) =>
      o.userId === customerId ||
      o.uid === customerId ||
      o.customerId === customerId,
  );
}

// Get summary stats for app orders
export function getAppOrdersStats() {
  const orders = getAppOrders();
  const totalOrders = orders.length;
  const totalRevenue = orders.reduce(
    (sum: number, o: any) => sum + (Number(o.amount) || 0),
    0,
  );
  const totalCustomers = new Set(
    orders.map((o: any) => o.userId || o.uid || o.customerId),
  ).size;

  const ordersByStatus = orders.reduce(
    (acc: any, o: any) => {
      const status = (o.orderStatus || o.status || "pending").toLowerCase();
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  return {
    totalOrders,
    totalRevenue,
    totalCustomers,
    ordersByStatus,
  };
}

// Get summary stats for app customers
export function getAppCustomersStats() {
  const customers = getAppCustomers();
  const totalCustomers = customers.length;
  const orders = getAppOrders();

  const customersByStatus = customers.reduce(
    (acc: any, c: any) => {
      const status = c.status || "active";
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  const customersWithOrders = new Set(
    orders.map((o: any) => o.userId || o.uid || o.customerId),
  ).size;

  return {
    totalCustomers,
    customersWithOrders,
    customersWithoutOrders: totalCustomers - customersWithOrders,
    customersByStatus,
  };
}

// ─── Admin Dashboard Data (Read-only in Inventory) ────────────

export function getAdminProducts() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (useDataStore.getState() as any).adminProducts || [];
}

export function getAdminCustomers() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (useDataStore.getState() as any).adminCustomers || [];
}

export function getAdminOrders() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (useDataStore.getState() as any).adminOrders || [];
}

export function getAdminProductById(productId: string) {
  const products = getAdminProducts();
  return products.find((p: any) => p.id === productId);
}

export function getAdminCustomerById(customerId: string) {
  const customers = getAdminCustomers();
  return customers.find((c: any) => c.id === customerId);
}

export function getAdminOrderById(orderId: string) {
  const orders = getAdminOrders();
  return orders.find((o: any) => o.id === orderId);
}

export function getAdminOrdersByCustomer(customerId: string) {
  const orders = getAdminOrders();
  return orders.filter(
    (o: any) =>
      o.userId === customerId ||
      o.uid === customerId ||
      o.customerId === customerId,
  );
}

export function getAdminOrdersStats() {
  const orders = getAdminOrders();
  const totalOrders = orders.length;
  const totalRevenue = orders.reduce(
    (sum: number, o: any) => sum + (Number(o.amount) || 0),
    0,
  );
  const totalCustomers = new Set(
    orders.map((o: any) => o.userId || o.uid || o.customerId),
  ).size;

  const ordersByStatus = orders.reduce(
    (acc: any, o: any) => {
      const status = (o.orderStatus || o.status || "pending").toLowerCase();
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  return {
    totalOrders,
    totalRevenue,
    totalCustomers,
    ordersByStatus,
  };
}

export function getAdminCustomersStats() {
  const customers = getAdminCustomers();
  const totalCustomers = customers.length;
  const orders = getAdminOrders();

  const customersByStatus = customers.reduce(
    (acc: any, c: any) => {
      const status = c.status || "active";
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  const customersWithOrders = new Set(
    orders.map((o: any) => o.userId || o.uid || o.customerId),
  ).size;

  return {
    totalCustomers,
    customersWithOrders,
    customersWithoutOrders: totalCustomers - customersWithOrders,
    customersByStatus,
  };
}

// ─── Inventory-only Products (NOT shown in Flutter app) ────────────────────

export function getInventoryProducts() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (useDataStore.getState() as any).inventoryProducts || [];
}

export async function saveInventoryProduct(product: Record<string, any>) {
  const stockValue = Number(
    product.stock ?? product.quantity ?? product.qty ?? 0,
  );

  if (!Number.isFinite(stockValue) || stockValue < 0) {
    throw new Error("Inventory product stock cannot be negative.");
  }

  const id = product.id || uid();
  const productRef = doc(db!, "inventoryProducts", id);

  const item = {
    ...product,
    id,
    isInventoryOnly: true,
    createdAt: product.createdAt || Date.now(),
    updatedAt: Date.now(),
  };

  if (isFirebaseConfigured && db) {
    await runTransaction(db, async (transaction) => {
      const existingSnap = await transaction.get(productRef);

      let dataToSave = { ...item };

      if (existingSnap.exists()) {
        const existing = existingSnap.data();

        // Preserve latest Firestore stock during ordinary product edits.
        dataToSave.stock =
          existing.stock ?? existing.quantity ?? existing.qty ?? 0;
        dataToSave.quantity = dataToSave.stock;
        dataToSave.qty = dataToSave.stock;

        // Preserve stock values of existing variants too.
        if (Array.isArray(item.variants)) {
          const existingVariants =
            existing.variants ||
            existing.productVariants ||
            existing.variantList ||
            [];

          dataToSave.variants = item.variants.map((variant: any) => {
            const oldVariant = existingVariants.find(
              (v: any) =>
                String(v.id || v.variantId) ===
                String(variant.id || variant.variantId),
            );

            if (!oldVariant) return variant;

            const stock =
              oldVariant.stock ?? oldVariant.quantity ?? oldVariant.qty ?? 0;

            return {
              ...variant,
              stock,
              quantity: stock,
              qty: stock,
            };
          });
        }
      }

      const clean = Object.fromEntries(
        Object.entries(dataToSave).filter(([_, v]) => v !== undefined),
      );

      transaction.set(productRef, clean, { merge: true });
    });
  } else {
    const cur = getInventoryProducts();

    const next = cur.some((x: any) => x.id === id)
      ? cur.map((x: any) => (x.id === id ? item : x))
      : [item, ...cur];

    (useDataStore.getState() as any).setCollection("inventoryProducts", next);
  }

  logActivity(
    "Saved inventory product",
    "inventoryProduct",
    item.name || id,
    id,
  );
}
// ─── Update a single field on an admin product (products collection) ────────

export async function updateProductField(
  productId: string,
  field: string,
  value: number | string,
) {
  const numValue =
    typeof value === "number" ? value : Number(String(value).trim());
  const isNum = Number.isFinite(numValue);

  if (field === "stock" && (!isNum || numValue < 0)) {
    throw new Error("Stock must be a valid non-negative number.");
  }

  const payload: Record<string, any> =
    field === "mrp"
      ? {
          originalPrice: isNum ? numValue : value,
          mrp: isNum ? numValue : value,
        }
      : field === "costPrice"
        ? {
            costPrice: isNum ? numValue : value,
            cost: isNum ? numValue : value,
          }
        : field === "price" || field === "sellingPrice"
          ? {
              price: isNum ? numValue : value,
              sellingPrice: isNum ? numValue : value,
              salePrice: isNum ? numValue : value,
            }
          : field === "stock"
            ? {
                stock: numValue,
                quantity: numValue,
                qty: numValue,
              }
            : { [field]: value };

  // Step 1: Persist the update before changing local data.
  if (isFirebaseConfigured && db) {
    try {
      await updateDoc(doc(db, "products", productId), payload as any);
    } catch (updateError) {
      try {
        await setDoc(doc(db, "products", productId), payload as any, {
          merge: true,
        });
      } catch (saveError) {
        console.error("Firebase product update failed:", {
          updateError,
          saveError,
        });

        throw new Error(
          "Failed to save product update to Firebase. Local stock was not updated.",
        );
      }
    }
  }

  // Step 2: Save local override only after backend save succeeds.
  if (
    ["costPrice", "sellingPrice", "price", "stock", "reorderLevel"].includes(
      field,
    )
  ) {
    const overrideKey = field === "price" ? "sellingPrice" : field;

    saveProductOverride(productId, {
      [overrideKey]: isNum ? numValue : undefined,
    });
  }

  // Step 3: Update the local admin store.
  const state = useDataStore.getState() as any;

  const updated = (state.adminProducts || []).map((p: any) =>
    p.id === productId ? { ...p, ...payload } : p,
  );

  state.setCollection("adminProducts", updated);
}

// ─── Update a field on an inventory-only product ────────────────────────────

export async function updateInventoryProductField(
  productId: string,
  field: string,
  value: number | string,
) {
  const numValue =
    typeof value === "number" ? value : Number(String(value).trim());
  const isNum = Number.isFinite(numValue);

  if (field === "stock" && (!isNum || numValue < 0)) {
    throw new Error("Inventory stock must be a valid non-negative number.");
  }

  const payload: Record<string, any> =
    field === "mrp"
      ? {
          originalPrice: isNum ? numValue : value,
          mrp: isNum ? numValue : value,
        }
      : field === "costPrice"
        ? {
            costPrice: isNum ? numValue : value,
            cost: isNum ? numValue : value,
          }
        : field === "price" || field === "sellingPrice"
          ? {
              price: isNum ? numValue : value,
              sellingPrice: isNum ? numValue : value,
              salePrice: isNum ? numValue : value,
            }
          : field === "stock"
            ? {
                stock: isNum ? numValue : 0,
                quantity: isNum ? numValue : 0,
                qty: isNum ? numValue : 0,
              }
            : { [field]: value };

  if (isFirebaseConfigured && db) {
    try {
      await updateDoc(doc(db, "inventoryProducts", productId), payload as any);
    } catch (updateError) {
      try {
        await setDoc(doc(db, "inventoryProducts", productId), payload as any, {
          merge: true,
        });
      } catch (saveError) {
        console.error("Failed to persist inventory product update:", {
          updateError,
          saveError,
        });
        throw new Error(
          "Failed to save inventory update to Firebase. Local stock was not updated.",
        );
      }
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = useDataStore.getState() as any;
  const updated = (state.inventoryProducts || []).map((p: any) =>
    p.id === productId ? { ...p, ...payload } : p,
  );
  state.setCollection("inventoryProducts", updated);
}

export async function updateVariantField(
  productId: string,
  variantId: string,
  field: string,
  value: number | string,
  variantName?: string,
) {
  const numValue = typeof value === "number" ? value : Number(value);

  if (field === "stock" && (!Number.isFinite(numValue) || numValue < 0)) {
    throw new Error("Variant stock cannot be negative.");
  }

  const isNum = !isNaN(numValue);

  if (field === "stock" && (!isNum || numValue < 0)) {
    throw new Error("Stock must be a valid non-negative number.");
  }

  const payload: Record<string, any> =
    field === "mrp"
      ? {
          originalPrice: isNum ? numValue : value,
          mrp: isNum ? numValue : value,
        }
      : field === "costPrice"
        ? {
            costPrice: isNum ? numValue : value,
            cost: isNum ? numValue : value,
          }
        : field === "price" || field === "sellingPrice"
          ? {
              price: isNum ? numValue : value,
              sellingPrice: isNum ? numValue : value,
              salePrice: isNum ? numValue : value,
            }
          : field === "stock"
            ? {
                stock: numValue,
                quantity: numValue,
                qty: numValue,
                updatedAt: Date.now(),
              }
            : { [field]: value };

  // Save to the variant document first.
 // Save to the variant document first.
if (isFirebaseConfigured && db) {
  const state = useDataStore.getState() as any;

  const inventoryProduct = (state.inventoryProducts || []).find(
    (p: any) => p.id === productId,
  );

  const collectionName =
    inventoryProduct?.isInventoryOnly ||
    inventoryProduct?.source === "manual"
      ? "inventoryProducts"
      : "products";

  try {
    await setDoc(
      doc(db, collectionName, productId, "variants", variantId),
      payload,
      { merge: true },
    );
  } catch (err) {
    console.error("Failed to save variant to Firebase:", err);
    throw new Error(
      "Failed to save variant update to Firebase. Local data was not updated.",
    );
  }
}

  // Firestore remains the single source of truth for stock; don't mirror
  // stock into LocalStorage where it can become stale.

  // Update local UI state.
  const state = useDataStore.getState() as any;

  const updated = (state.adminProducts || []).map((p: any) =>
    p.id === productId
      ? {
          ...p,
          variants: (p.variants || []).map((v: any) =>
            v.id === variantId ? { ...v, ...payload } : v,
          ),
        }
      : p,
  );

  state.setCollection("adminProducts", updated);
}
