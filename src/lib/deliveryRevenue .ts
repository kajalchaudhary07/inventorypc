
import type { SalesOrder } from "@/types";

export type DeliveryRevenuePeriod =
  | "day"
  | "week"
  | "month"
  | "lifetime"
  | "custom";

export interface DeliveryRevenueSummary {
  revenue: number;
  orderCount: number;
  standardRevenue: number;
  emergencyRevenue: number;
  orders: (SalesOrder & { deliveryRevenue: number })[];
}

// Get delivery revenue from an individual order
export function getOrderDeliveryRevenue(order: SalesOrder | any): number {
  const charges = Array.isArray(order?.extraCharges)
    ? order.extraCharges
    : [];

  const deliveryCharges = charges.filter((charge: any) => {
    const label = String(charge?.label || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");

    return [
      "delivery",
      "delivery charge",
      "delivery charges",
      "delivery fee",
      "shipping",
      "shipping charge",
      "shipping charges",
    ].includes(label);
  });

  if (deliveryCharges.length) {
    return deliveryCharges.reduce(
      (sum: number, charge: any) =>
        sum + Math.max(0, Number(charge?.amount) || 0),
      0
    );
  }

  // Emergency delivery fee
  const emergencyFee = Math.max(
    0,
    Number(order?.emergencyFee) || 0
  );

  if (emergencyFee > 0) return emergencyFee;

  // Older manual orders
  return Math.max(
    0,
    Number(order?.deliveryCharge ?? order?.deliveryFee ?? 0) || 0
  );
}

// Calculate the starting date for the selected period
function getPeriodStart(
  period: DeliveryRevenuePeriod,
  now: Date
): number {
  if (period === "lifetime") return 0;

  const start = new Date(now);
  start.setHours(0, 0, 0, 0);

  if (period === "week") {
    start.setDate(start.getDate() - 6);
  }

  if (period === "month") {
    start.setDate(1);
  }

  return start.getTime();
}

// Calculate delivery revenue for all orders
export function getDeliveryRevenueSummary(
  orders: SalesOrder[],
  period: DeliveryRevenuePeriod,
  now = new Date(),
  customStartDate?: Date,
  customEndDate?: Date
): DeliveryRevenueSummary {
  let start = getPeriodStart(
    period === "custom" ? "lifetime" : period,
    now
  );

  let end = now.getTime();

  if (period === "custom" && customStartDate && customEndDate) {
    const rangeStart = new Date(customStartDate);
    rangeStart.setHours(0, 0, 0, 0);

    const rangeEnd = new Date(customEndDate);
    rangeEnd.setHours(23, 59, 59, 999);

    start = rangeStart.getTime();
    end = rangeEnd.getTime();
  }

  const validOrders = (orders || [])
    .filter((order: any) => {
      const status = String(order?.status || "").toLowerCase();
      const createdAt = Number(order?.createdAt) || 0;

      return (
        !order?.isDeleted &&
        !order?.isPermanentlyDeleted &&
        status !== "cancelled" &&
        status !== "returned" &&
        createdAt >= start &&
        createdAt <= end
      );
    })
    .map((order: any) => ({
      ...order,
      deliveryRevenue: getOrderDeliveryRevenue(order),
    }))
    .filter((order: any) => order.deliveryRevenue > 0)
    .sort(
      (a: any, b: any) =>
        Number(b.createdAt) - Number(a.createdAt)
    );

  const emergencyRevenue = validOrders.reduce(
    (sum: number, order: any) => {
      const isEmergency =
        Boolean(order.isEmergency) ||
        String(order.deliveryType || "").toLowerCase() === "emergency";

      return sum + (isEmergency ? order.deliveryRevenue : 0);
    },
    0
  );

  const revenue = validOrders.reduce(
    (sum: number, order: any) =>
      sum + order.deliveryRevenue,
    0
  );

  return {
    revenue,
    orderCount: validOrders.length,
    emergencyRevenue,
    standardRevenue: revenue - emergencyRevenue,
    orders: validOrders,
  };
}

// Period names displayed in the UI
export const DELIVERY_REVENUE_PERIOD_LABELS: Record<
  DeliveryRevenuePeriod,
  string
> = {
  day: "Daily",
  week: "Weekly",
  month: "Monthly",
  lifetime: "Lifetime",
  custom: "Custom Range",
};
