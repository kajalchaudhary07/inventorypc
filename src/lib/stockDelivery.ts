export interface DeliveryStockItem {
  productId: string;
  variantId?: string;
  itemName?: string;
  quantity: number;
}

// App orders use "::" while inventory orders use "__". Variant IDs can
// contain separators themselves, so only remove the first separator.
export function parseDeliveryStockItems(lines: { productId: string; qty: number; name?: string }[]): DeliveryStockItem[] {
  if (!lines.length) throw new Error("The order has no products to deduct from inventory.");
  const groups = new Map<string, DeliveryStockItem>();
  for (const line of lines) {
    const id = String(line.productId || "").trim();
    const quantity = Number(line.qty);
    if (!id || !Number.isFinite(quantity) || quantity <= 0) throw new Error("The order contains an invalid product or quantity.");
    const positions = [id.indexOf("__"), id.indexOf("::")].filter((index) => index > 0);
    const splitAt = positions.length ? Math.min(...positions) : -1;
    const productId = splitAt < 0 ? id : id.slice(0, splitAt);
    const variantId = splitAt < 0 ? undefined : id.slice(splitAt + 2);
    if (splitAt >= 0 && !variantId) throw new Error("The order contains an invalid variant.");
    const itemName = String(line.name ?? "").trim() || undefined;
    const key = JSON.stringify([productId, variantId ?? null, variantId ? null : itemName ?? null]);
    const previous = groups.get(key);
    if (previous) previous.quantity += quantity;
    else groups.set(key, { productId, variantId, ...(itemName ? { itemName } : {}), quantity });
  }
  return [...groups.values()];
}

export type StockVariant = { id?: string; variantId?: string; attribute?: string; value?: string; shadeName?: string; name?: string; stock?: number; quantity?: number; qty?: number };

// Some app orders retain the selected shade in the item name but discard its ID.
// Never guess when the name is missing or matches more than one variant.
export function findDeliveryVariant(
  variants: StockVariant[],
  variantId?: string,
  itemName?: string,
): StockVariant | undefined {
  if (!variants.length) {
    if (variantId) throw new Error("The ordered variant no longer exists.");
    return undefined;
  }
  if (variantId) {
    const matches = variants.filter((variant) => String(variant.id ?? variant.variantId ?? "") === variantId);
    if (matches.length === 1) return matches[0];
    throw new Error("The ordered variant could not be uniquely matched.");
  }
  const label = String(itemName ?? "").split(" • ").slice(1).join(" • ").trim().toLowerCase();
  const matches = label ? variants.filter((variant) => [variant.value, variant.shadeName, variant.name].some((value) => String(value ?? "").trim().toLowerCase() === label)) : [];
  if (matches.length === 1) return matches[0];
  throw new Error("Select the ordered variant before deducting its stock.");
}

export type StockLedgerItem = {
  productId: string;
  variantId?: string;
  identity?: string;
  itemName?: string;
  source: "manual" | "app";
  quantity: number;
};

export function inventoryStockAction(status: string, applied: boolean): "deduct" | "restore" | "none" {
  const value = status.trim().toLowerCase();
  if (["packed", "dispatched", "delivered"].includes(value) && !applied) return "deduct";
  if (["returned", "cancelled"].includes(value) && applied) return "restore";
  return "none";
}
