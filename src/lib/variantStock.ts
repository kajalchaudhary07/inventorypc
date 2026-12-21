// Products can contain an inline variant and a separate variant document with
// different IDs. Match only when both representations have an attribute/value.
export function variantStockIdentity(variant: { attribute?: unknown; value?: unknown; shadeName?: unknown } | null | undefined): string | null {
  const normalize = (part: unknown) => String(part ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const attribute = normalize(variant?.attribute);
  const value = normalize(variant?.value ?? variant?.shadeName);
  return attribute && value ? JSON.stringify([attribute, value]) : null;
}

export function uniqueVariantStockIdentity(variants: any[], variant: any): string | null {
  const identity = variantStockIdentity(variant);
  return identity && variants.filter((item) => variantStockIdentity(item) === identity).length === 1 ? identity : null;
}
