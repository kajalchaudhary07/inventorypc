import type { GstMode, GstTaxType, OrderLine } from "@/types";

// Official Indian GST State & UT codes (2-digit prefix of GSTIN)
export const INDIAN_STATE_CODES: Record<string, string> = {
  "01": "JAMMU AND KASHMIR",
  "02": "HIMACHAL PRADESH",
  "03": "PUNJAB",
  "04": "CHANDIGARH",
  "05": "UTTARAKHAND",
  "06": "HARYANA",
  "07": "DELHI",
  "08": "RAJASTHAN",
  "09": "UTTAR PRADESH",
  "10": "BIHAR",
  "11": "SIKKIM",
  "12": "ARUNACHAL PRADESH",
  "13": "NAGALAND",
  "14": "MANIPUR",
  "15": "MIZORAM",
  "16": "TRIPURA",
  "17": "MEGHALAYA",
  "18": "ASSAM",
  "19": "WEST BENGAL",
  "20": "JHARKHAND",
  "21": "ODISHA",
  "22": "CHHATTISGARH",
  "23": "MADHYA PRADESH",
  "24": "GUJARAT",
  "26": "DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "27": "MAHARASHTRA",
  "29": "KARNATAKA",
  "30": "GOA",
  "31": "LAKSHADWEEP",
  "32": "KERALA",
  "33": "TAMIL NADU",
  "34": "PUDUCHERRY",
  "35": "ANDAMAN AND NICOBAR ISLANDS",
  "36": "TELANGANA",
  "37": "ANDHRA PRADESH",
  "38": "LADAKH",
};

export const INDIAN_STATES_LIST = Object.entries(INDIAN_STATE_CODES)
  .map(([code, name]) => ({ code, name, label: `${name} (${code})` }))
  .sort((a, b) => a.name.localeCompare(b.name));

/**
 * Resolves a human-readable "STATE (CODE)" string from a GSTIN, state name, or fallback.
 */
export function resolvePlaceOfSupply(
  placeOfSupply?: string,
  customerGstin?: string,
  fallbackState?: string
): string {
  const gstin = (customerGstin || "").trim().toUpperCase();
  if (/^\d{2}[A-Z0-9]{13}$/.test(gstin)) {
    const code = gstin.slice(0, 2);
    if (INDIAN_STATE_CODES[code]) {
      return `${INDIAN_STATE_CODES[code]} (${code})`;
    }
  }
  const raw = (placeOfSupply || fallbackState || "Maharashtra").trim();
  if (/\(\d{2}\)$/.test(raw)) return raw.toUpperCase();
  const upper = raw.split(",")[0].trim().toUpperCase();
  const match =
    Object.entries(INDIAN_STATE_CODES).find(([, name]) => name === upper) ||
    Object.entries(INDIAN_STATE_CODES).find(([, name]) => upper.startsWith(name + " ") || upper.includes(name));
  return match ? `${match[1]} (${match[0]})` : upper || "MAHARASHTRA (27)";
}

/**
 * Extracts the 2-digit GST state code from a GSTIN or "STATE (27)" string.
 */
export function extractStateCode(gstinOrState?: string): string | null {
  const s = (gstinOrState || "").trim().toUpperCase();
  if (/^\d{2}[A-Z0-9]{13}$/.test(s)) return s.slice(0, 2);
  const parenMatch = s.match(/\((\d{2})\)/);
  if (parenMatch) return parenMatch[1];
  const stateName = s.split(",")[0].trim();
  const found =
    Object.entries(INDIAN_STATE_CODES).find(([, name]) => name === stateName) ||
    Object.entries(INDIAN_STATE_CODES).find(([, name]) => stateName.startsWith(name + " ") || stateName.includes(name));
  return found ? found[0] : null;
}

/**
 * Auto-detects intra-state (CGST+SGST) vs inter-state (IGST).
 */
export function detectTaxType(
  sellerGstinOrState?: string,
  placeOfSupply?: string,
  customerGstin?: string
): GstTaxType {
  const sellerCode = extractStateCode(sellerGstinOrState) || "27";
  const buyerCode = extractStateCode(customerGstin) || extractStateCode(placeOfSupply);
  if (!buyerCode || buyerCode === sellerCode) return "cgst_sgst";
  return "igst";
}

export interface ComputedGstLine {
  qty: number;
  grossUnitPrice: number; // entered SP per unit
  baseUnitRate: number; // unit rate excl. GST
  discount: number;
  gstRate: number;
  taxableValue: number;
  cgstRate: number;
  cgstAmount: number;
  sgstRate: number;
  sgstAmount: number;
  igstRate: number;
  igstAmount: number;
  totalGst: number;
  lineTotal: number;
  profit: number;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Computes tax & totals for a single order line under:
 * - "none": No GST charged/shown (total = price*qty - discount)
 * - "exclusive": SP is base price; GST is added ON TOP (total = net + gst)
 * - "inclusive": SP already includes GST (Zepto/MRP style); GST is back-calculated
 */
export function computeGstLine(
  l: OrderLine,
  gstMode: GstMode = "exclusive",
  taxType: GstTaxType = "cgst_sgst"
): ComputedGstLine {
  const qty = Number(l.qty) || 0;
  const price = Number(l.price) || 0;
  const cost = Number(l.cost) || 0;
  const discount = Number(l.discount) || 0;
  const effectiveRate = gstMode === "none" ? 0 : Math.max(0, Number(l.gstRate) || 0);

  let taxableValue = 0;
  let totalGst = 0;
  let lineTotal = 0;
  let baseUnitRate = price;

  if (gstMode === "none" || effectiveRate === 0) {
    taxableValue = r2(price * qty - discount);
    totalGst = 0;
    lineTotal = taxableValue;
    baseUnitRate = price;
  } else if (gstMode === "inclusive") {
    const grossAfterDisc = Math.max(0, price * qty - discount);
    const divisor = 1 + effectiveRate / 100;
    taxableValue = r2(grossAfterDisc / divisor);
    totalGst = r2(grossAfterDisc - taxableValue);
    lineTotal = r2(grossAfterDisc);
    baseUnitRate = r2(price / divisor);
  } else {
    // exclusive: add GST on top of SP
    taxableValue = r2(Math.max(0, price * qty - discount));
    totalGst = r2((taxableValue * effectiveRate) / 100);
    lineTotal = r2(taxableValue + totalGst);
    baseUnitRate = price;
  }

  let cgstRate = 0;
  let cgstAmount = 0;
  let sgstRate = 0;
  let sgstAmount = 0;
  let igstRate = 0;
  let igstAmount = 0;

  if (effectiveRate > 0) {
    if (taxType === "igst") {
      igstRate = effectiveRate;
      igstAmount = totalGst;
    } else {
      cgstRate = r2(effectiveRate / 2);
      sgstRate = r2(effectiveRate / 2);
      cgstAmount = r2(totalGst / 2);
      sgstAmount = r2(totalGst - cgstAmount); // ensures cgst + sgst === totalGst exactly
    }
  }

  const profit = r2(taxableValue - cost * qty);

  return {
    qty,
    grossUnitPrice: price,
    baseUnitRate,
    discount,
    gstRate: effectiveRate,
    taxableValue,
    cgstRate,
    cgstAmount,
    sgstRate,
    sgstAmount,
    igstRate,
    igstAmount,
    totalGst,
    lineTotal,
    profit,
  };
}

export interface TaxSlabSummary {
  gstRate: number;
  taxableValue: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  totalTax: number;
}

export function groupTaxSlabs(computedLines: ComputedGstLine[]): TaxSlabSummary[] {
  const map = new Map<number, TaxSlabSummary>();
  for (const l of computedLines) {
    const cur = map.get(l.gstRate) || {
      gstRate: l.gstRate,
      taxableValue: 0,
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: 0,
      totalTax: 0,
    };
    cur.taxableValue = r2(cur.taxableValue + l.taxableValue);
    cur.cgstAmount = r2(cur.cgstAmount + l.cgstAmount);
    cur.sgstAmount = r2(cur.sgstAmount + l.sgstAmount);
    cur.igstAmount = r2(cur.igstAmount + l.igstAmount);
    cur.totalTax = r2(cur.totalTax + l.totalGst);
    map.set(l.gstRate, cur);
  }
  return [...map.values()].sort((a, b) => a.gstRate - b.gstRate);
}
