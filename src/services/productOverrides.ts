/**
 * Product Overrides Storage Service
 * Manages frontend-only persistent overrides for App Products using localStorage
 * Overrides are keyed by product ID and stored separately from backend data
 *
 * Variant stock overrides are stored in a separate key, keyed as
 * `${productId}__${variantId}`, so Flutter app Firestore overwrites cannot
 * reset stock values edited inside the inventory admin.
 */

export interface ProductOverride {
  costPrice?: number;
  sellingPrice?: number;
  stock?: number;
  reorderLevel?: number;
  gstRate?: number;
  hsnCode?: string;
  updatedAt?: number;
}

export interface StoredOverrides {
  [productId: string]: ProductOverride;
}

const STORAGE_KEY = "purecuts_product_overrides";

// ─── Variant Stock Overrides ──────────────────────────────────────────────────

const VARIANT_STOCK_KEY = "purecuts_variant_stock_overrides";

export interface StoredVariantStockOverrides {
  /** key = `${productId}__${variantId}`, value = stock number */
  [compositeKey: string]: number;
}

export function getVariantStockOverrides(): StoredVariantStockOverrides {
  try {
    const stored = localStorage.getItem(VARIANT_STOCK_KEY);
    return stored ? JSON.parse(stored) : {};
  } catch {
    return {};
  }
}

export function saveVariantStockOverride(
  productId: string,
  variantId: string,
  stock: number,
  variantName?: string
): void {
  try {
    const overrides = getVariantStockOverrides();
    overrides[`${productId}__${variantId}`] = stock;
    if (variantName) {
      overrides[`${productId}__${variantName}`] = stock;
    }
    localStorage.setItem(VARIANT_STOCK_KEY, JSON.stringify(overrides));
  } catch (error) {
    console.error("Failed to save variant stock override:", error);
  }
}

export function deleteVariantStockOverride(
  productId: string,
  variantId: string
): void {
  try {
    const overrides = getVariantStockOverrides();
    delete overrides[`${productId}__${variantId}`];
    localStorage.setItem(VARIANT_STOCK_KEY, JSON.stringify(overrides));
  } catch (error) {
    console.error("Failed to delete variant stock override:", error);
  }
}

export function clearAllVariantStockOverrides(): void {
  try {
    localStorage.removeItem(VARIANT_STOCK_KEY);
  } catch (error) {
    console.error("Failed to clear variant stock overrides:", error);
  }
}

/**
 * Apply variant-level stock overrides to a product's variants array.
 * Returns the product with updated variant.stock values where an override exists.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyVariantStockOverrides<T extends Record<string, any>>(
  product: T
): T {
  const variants: any[] = Array.isArray((product as any).variants)
    ? (product as any).variants
    : [];
  if (variants.length === 0) return product;

  const overrides = getVariantStockOverrides();
  const productId = String(product.id || "");
  let changed = false;

  const updatedVariants = variants.map((v: any) => {
    if (v._manualInventoryStock) return v;
    const key = `${productId}__${String(v.id || "")}`;
    const keyByName = `${productId}__${String(v.name || v.shadeName || v.value || "")}`;
    if (key in overrides) {
      changed = true;
      return { ...v, stock: overrides[key], quantity: overrides[key], qty: overrides[key] };
    }
    if (keyByName in overrides) {
      changed = true;
      return { ...v, stock: overrides[keyByName], quantity: overrides[keyByName], qty: overrides[keyByName] };
    }
    return v;
  });

  return changed ? { ...product, variants: updatedVariants } : product;
}

/**
 * Get all stored overrides
 */
export function getStoredOverrides(): StoredOverrides {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored ? JSON.parse(stored) : {};
  } catch (error) {
    console.error("Failed to read product overrides from localStorage:", error);
    return {};
  }
}

/**
 * Get override for a specific product
 */
export function getProductOverride(productId: string): ProductOverride | null {
  const overrides = getStoredOverrides();
  return overrides[productId] || null;
}

/**
 * Save/update override for a product
 */
export function saveProductOverride(productId: string, override: ProductOverride): void {
  try {
    const overrides = getStoredOverrides();
    overrides[productId] = {
      ...overrides[productId],
      ...override,
      updatedAt: Date.now(),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
  } catch (error) {
    console.error("Failed to save product override to localStorage:", error);
  }
}

/**
 * Delete override for a product
 */
export function deleteProductOverride(productId: string): void {
  try {
    const overrides = getStoredOverrides();
    delete overrides[productId];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
  } catch (error) {
    console.error("Failed to delete product override from localStorage:", error);
  }
}

/**
 * Clear all overrides
 */
export function clearAllOverrides(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    console.error("Failed to clear product overrides from localStorage:", error);
  }
}

/**
 * Merge product with its stored overrides
 * Returns a new object with original data + applied overrides
 */
export function mergeProductWithOverrides<T extends Record<string, unknown>>(
  product: T,
  override: ProductOverride | null
): T {
  if (!override) return product;

  const merged = { ...product };
  if (override.costPrice !== undefined) (merged as any).costPrice = override.costPrice;
  if (override.sellingPrice !== undefined) (merged as any).sellingPrice = override.sellingPrice;
  if (override.stock !== undefined && !(product as any)._manualInventoryStock) (merged as any).stock = override.stock;
  if (override.reorderLevel !== undefined) (merged as any).reorderLevel = override.reorderLevel;
  if (override.gstRate !== undefined && !(product as any)._manualInventoryGst) (merged as any).gstRate = override.gstRate;
  if (override.hsnCode !== undefined) (merged as any).hsnCode = override.hsnCode;
  return merged;
}

/**
 * Get merged product data (original + overrides)
 */
export function getMergedProduct<T extends Record<string, unknown>>(product: T): T {
  const override = getProductOverride(String(product.id || ""));
  return mergeProductWithOverrides(product, override);
}

/**
 * Get all merged products with their overrides applied (top-level + variant stock)
 */
export function getMergedProducts<T extends Record<string, unknown>>(products: T[]): T[] {
  const overrides = getStoredOverrides();
  return products.map((product) => {
    const productId = String(product.id || "");
    const override = overrides[productId];
    // Browser-local stock can differ between users. Stock comes from the shared store.
    return mergeProductWithOverrides(product, override ? { ...override, stock: undefined } : null);
  });
}
