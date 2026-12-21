export function basePriceBeforeGst(product: { basePrice?: unknown; price?: unknown; sellingPrice?: unknown }, originalRate: number): number | undefined {
  if (product.basePrice != null) return Number(product.basePrice);
  const price = product.price ?? product.sellingPrice;
  return price == null ? undefined : Math.round((Number(price) / (1 + originalRate / 100) + Number.EPSILON) * 100) / 100;
}

export function priceWithGst(basePrice: number, rate: number): number {
  return Math.round((basePrice * (1 + rate / 100) + Number.EPSILON) * 100) / 100;
}
