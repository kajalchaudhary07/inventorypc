import type { GstMode, OrderLine, Product, SalesOrder, StockMovement } from "@/types";
import { computeGstLine } from "./gst";

export const getProductStock = (p: any) => {
  const variants =
    p?.variants ??
    p?.productVariants ??
    p?.variantList ??
    [];

  if (Array.isArray(variants) && variants.length > 0) {
    return variants.reduce(
      (sum: number, v: any) =>
        sum + Number(v.stock ?? v.quantity ?? v.qty ?? 0),
      0,
    );
  }

  return Number(p?.stock ?? p?.quantity ?? p?.qty ?? 0);
};

export const available = (p: Product) => getProductStock(p) - (p.reserved ?? 0);
export const margin = (p: Product) =>
  p.sellingPrice > 0 ? ((p.sellingPrice - p.costPrice) / p.sellingPrice) * 100 : 0;
export const profitPerUnit = (p: Product) => p.sellingPrice - p.costPrice;
export const invValue = (p: Product) => {
  if ((p as any).variants && (p as any).variants.length > 0) {
    return (p as any).variants.reduce((sum: number, v: any) => sum + (Number(v.stock) || 0) * Number(v.costPrice ?? v.cost ?? p.costPrice ?? (p as any).cost ?? 0), 0);
  }
  return (p.stock ?? 0) * (p.costPrice ?? 0);
};
export const isLow = (p: Product) => {
  const stock = getProductStock(p);
  const trigger = (p as any).reorderTriggerValue || p.reorderLevel || 5;
  return stock > 0 && stock <= trigger;
};
export const isOut = (p: Product) => getProductStock(p) === 0;

// ---- Order line / order totals (supports Non-GST, Exclusive +GST, Inclusive MRP)
export function lineNet(l: OrderLine) {
  const price = Number(l.price) || 0;
  const qty = Number(l.qty) || 0;
  const discount = Number(l.discount) || 0;
  return price * qty - discount;
}
export function lineGst(l: OrderLine, gstMode: GstMode = "exclusive") {
  return computeGstLine(l, gstMode).totalGst;
}
export function lineProfit(l: OrderLine, gstMode: GstMode = "exclusive") {
  if (gstMode === "inclusive") {
    return computeGstLine(l, "inclusive").profit;
  }
  const price = Number(l.price) || 0;
  const cost = Number(l.cost) || 0;
  const qty = Number(l.qty) || 0;
  const discount = Number(l.discount) || 0;
  return (price - cost) * qty - discount;
}
export function orderTotals(
  lines: OrderLine[],
  extraCharges: { amount: number }[] = [],
  gstMode: GstMode = "exclusive"
) {
  const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  const discountTotal = r2(lines.reduce((s, l) => s + (Number(l.discount) || 0), 0));
  const extraChargesTotal = r2(extraCharges.reduce((s, c) => s + (Number(c.amount) || 0), 0));

  if (gstMode === "none") {
    const subtotal = r2(lines.reduce((s, l) => s + (Number(l.price) || 0) * (Number(l.qty) || 0), 0));
    const profit = r2(lines.reduce((s, l) => s + lineProfit(l, "none"), 0));
    const total = r2(subtotal - discountTotal + extraChargesTotal);
    return { subtotal, discountTotal, gstTotal: 0, profit, extraChargesTotal, total };
  }

  if (gstMode === "inclusive") {
    const computed = lines.map((l) => computeGstLine(l, "inclusive"));
    const taxableSum = r2(computed.reduce((s, c) => s + c.taxableValue, 0));
    const gstTotal = r2(computed.reduce((s, c) => s + c.totalGst, 0));
    const profit = r2(computed.reduce((s, c) => s + c.profit, 0));
    const subtotal = r2(taxableSum + discountTotal);
    const linesGrandTotal = r2(computed.reduce((s, c) => s + c.lineTotal, 0));
    const total = r2(linesGrandTotal + extraChargesTotal);
    return { subtotal, discountTotal, gstTotal, profit, extraChargesTotal, total };
  }

  const subtotal = r2(lines.reduce((s, l) => s + (Number(l.price) || 0) * (Number(l.qty) || 0), 0));
  const gstTotal = r2(lines.reduce((s, l) => s + lineGst(l, "exclusive"), 0));
  const profit = r2(lines.reduce((s, l) => s + lineProfit(l, "exclusive"), 0));
  const total = r2(subtotal - discountTotal + gstTotal + extraChargesTotal);
  return { subtotal, discountTotal, gstTotal, profit, extraChargesTotal, total };
}

// ---- Analytics aggregations --------------------------------------------
export function salesByDay(orders: SalesOrder[], days = 7) {
  const out: { label: string; sales: number; profit: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const start = d.getTime();
    const end = start + 86400000;
    const dayOrders = orders.filter(
      (o) => o.createdAt >= start && o.createdAt < end && o.status !== "Cancelled"
    );
    out.push({
      label: d.toLocaleDateString("en-IN", { weekday: "short" }),
      sales: dayOrders.reduce((s, o) => s + o.total, 0),
      profit: dayOrders.reduce((s, o) => s + o.profit, 0),
    });
  }
  return out;
}

export function salesByMonth(orders: SalesOrder[], months = 6) {
  const out: { label: string; sales: number; profit: number }[] = [];
  const now = new Date();
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const start = d.getTime();
    const end = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
    const mo = orders.filter(
      (o) => o.createdAt >= start && o.createdAt < end && o.status !== "Cancelled"
    );
    out.push({
      label: d.toLocaleDateString("en-IN", { month: "short" }),
      sales: mo.reduce((s, o) => s + o.total, 0),
      profit: mo.reduce((s, o) => s + o.profit, 0),
    });
  }
  return out;
}

export function topProducts(orders: SalesOrder[], limit = 5) {
  const map = new Map<string, { name: string; qty: number; revenue: number }>();
  orders
    .filter((o) => o.status !== "Cancelled")
    .forEach((o) =>
      (o.lines || []).forEach((l) => {
        const cur = map.get(l.productId) || { name: l.name, qty: 0, revenue: 0 };
        cur.qty += l.qty;
        cur.revenue += l.price * l.qty;
        map.set(l.productId, cur);
      })
    );
  return [...map.values()].sort((a, b) => b.qty - a.qty).slice(0, limit);
}

export function topSalons(orders: SalesOrder[], limit = 5) {
  const map = new Map<string, { name: string; revenue: number }>();
  orders
    .filter((o) => o.status !== "Cancelled")
    .forEach((o) => {
      const cur = map.get(o.salonId) || { name: o.salonName, revenue: 0 };
      cur.revenue += o.total;
      map.set(o.salonId, cur);
    });
  return [...map.values()].sort((a, b) => b.revenue - a.revenue).slice(0, limit);
}

// Per-salon revenue AND profit, with optional min thresholds, sorted by a chosen
// metric. Used by the dashboard Top Salon Customers card.
export function salonsRanked(
  orders: SalesOrder[],
  opts: { by: "revenue" | "profit"; minRevenue?: number; minProfit?: number; limit?: number } = { by: "revenue" }
) {
  const { by, minRevenue = 0, minProfit = 0, limit = 5 } = opts;
  const map = new Map<string, { name: string; revenue: number; profit: number }>();
  orders
    .filter((o) => o.status !== "Cancelled")
    .forEach((o) => {
      const cur = map.get(o.salonId) || { name: o.salonName, revenue: 0, profit: 0 };
      cur.revenue += o.total;
      cur.profit += o.profit;
      map.set(o.salonId, cur);
    });
  return [...map.values()]
    .filter((s) => s.revenue >= minRevenue && s.profit >= minProfit)
    .sort((a, b) => (by === "profit" ? b.profit - a.profit : b.revenue - a.revenue))
    .slice(0, limit);
}

export function movementByDay(moves: StockMovement[], days = 7) {
  const out: { label: string; in: number; out: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const start = d.getTime();
    const end = start + 86400000;
    const dayMoves = moves.filter((m) => m.createdAt >= start && m.createdAt < end);
    out.push({
      label: d.toLocaleDateString("en-IN", { weekday: "short" }),
      in: dayMoves.filter((m) => m.qty > 0).reduce((s, m) => s + m.qty, 0),
      out: dayMoves.filter((m) => m.qty < 0).reduce((s, m) => s + Math.abs(m.qty), 0),
    });
  }
  return out;
}

// Fast / slow / dead stock classification from sales velocity
export function stockVelocity(products: Product[], orders: SalesOrder[]) {
  const sold = new Map<string, number>();
  orders
    .filter((o) => o.status !== "Cancelled" && o.createdAt >= Date.now() - 30 * 86400000)
    .forEach((o) => (o.lines || []).forEach((l) => sold.set(l.productId, (sold.get(l.productId) || 0) + l.qty)));
  return products.map((p) => {
    const q = sold.get(p.id) || 0;
    let band: "fast" | "slow" | "dead" = "dead";
    if (q >= 20) band = "fast";
    else if (q > 0) band = "slow";
    return { product: p, sold: q, band };
  });
}
