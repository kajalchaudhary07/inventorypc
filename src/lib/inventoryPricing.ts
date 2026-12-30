export function basePriceBeforeGst(product: { basePrice?: unknown; price?: unknown; sellingPrice?: unknown }, originalRate: number): number | undefined {
  if (product.basePrice != null) return Number(product.basePrice);
  const price = product.price ?? product.sellingPrice;
  return price == null ? undefined : Math.round((Number(price) / (1 + originalRate / 100) + Number.EPSILON) * 100) / 100;
}

export function priceWithGst(basePrice: number, rate: number): number {
  return Math.round((basePrice * (1 + rate / 100) + Number.EPSILON) * 100) / 100;
}

export function inventoryProductGst(product: any, variant?: any, fallback = 0): number {
  const raw = variant?.gstRate ?? variant?.gstPercent ?? product?.gstRate ?? product?.gstPercent ?? fallback;
  const rate = Number(raw);
  return Number.isFinite(rate) ? Math.max(0, rate) : fallback;
}

export function inventorySellingPrice(product: any, variant?: any, inventoryOnly = false): number {
  const source = variant && (variant.basePrice != null || variant.price != null || variant.sellingPrice != null) ? variant : product;
  if (inventoryOnly) return Number(source?.price ?? source?.sellingPrice ?? 0) || 0;
  return basePriceBeforeGst(source ?? {}, inventoryProductGst(product, variant)) ?? 0;
}
