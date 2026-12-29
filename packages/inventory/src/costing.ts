import { InventoryError } from "./types.js";

/**
 * Standard mathematical Round Half Up (BRD Section 3.3, STT 15 temporary lock: 2 decimals / 0.01m).
 */
export function roundHalfUp(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) {
    throw new InventoryError("INVALID_NUMBER", "Numeric input must be finite.", 400);
  }
  const factor = 10 ** decimals;
  const epsilon = value >= 0 ? Number.EPSILON * Math.abs(value) * factor : -Number.EPSILON * Math.abs(value) * factor;
  const scaled = value * factor + epsilon;
  const rounded = scaled >= 0 ? Math.floor(scaled + 0.5) : Math.ceil(scaled - 0.5);
  const result = rounded / factor;
  return Object.is(result, -0) ? 0 : result;
}

export function roundQty(qty: number, precisionScale = 2): number {
  return roundHalfUp(qty, precisionScale);
}

export function roundMoney(amount: number): number {
  return roundHalfUp(amount, 0);
}

/**
 * UT-COST-01: Weighted Average Cost calculation.
 * Formula: ((oldQty * oldCost) + (inQty * inCost)) / (oldQty + inQty)
 * Handles oldQty = 0, oldQty > 0, and prevents divide-by-zero cleanly.
 */
export function calcWeightedAverageCost(
  oldQty: number,
  oldCost: number,
  inQty: number,
  inCost: number,
  costDecimals = 0,
): number {
  if (oldQty < 0 || inQty < 0 || oldCost < 0 || inCost < 0) {
    throw new InventoryError("INVALID_COST_INPUT", "Quantities and unit costs cannot be negative.", 400);
  }
  const totalQty = roundQty(oldQty + inQty, 4);
  if (totalQty <= 0) {
    return roundHalfUp(inCost > 0 ? inCost : oldCost, costDecimals);
  }
  if (oldQty === 0) {
    return roundHalfUp(inCost, costDecimals);
  }
  const totalVal = oldQty * oldCost + inQty * inCost;
  return roundHalfUp(totalVal / totalQty, costDecimals);
}

/**
 * Batch Weighted Average Cost for multiple inbound lines of the same SKU in one receipt.
 */
export function calcWeightedAverageCostBatch(
  oldQty: number,
  oldCost: number,
  inboundLines: Array<{ qty: number; unitCost: number }>,
  costDecimals = 0,
): { newQty: number; newAvgCost: number } {
  let runningQty = oldQty;
  let runningCost = oldCost;
  for (const line of inboundLines) {
    runningCost = calcWeightedAverageCost(runningQty, runningCost, line.qty, line.unitCost, 6);
    runningQty = roundQty(runningQty + line.qty, 2);
  }
  return {
    newQty: roundQty(runningQty, 2),
    newAvgCost: roundHalfUp(runningCost, costDecimals),
  };
}

/**
 * UT-COST-02: Leftover fabric return cost rule (Owner decision 29/12/2026).
 * Always uses the SKU's default_cost so returned leftover fabric never dilutes WAC with 0 VND.
 */
export function calcLeftoverReturnCost(sku: {
  default_cost?: number;
  defaultCost?: number;
}): number {
  const cost = sku.default_cost ?? sku.defaultCost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
    throw new InventoryError(
      "MISSING_DEFAULT_COST",
      "SKU default_cost must be a valid non-negative number for leftover return.",
      400,
    );
  }
  return roundMoney(cost);
}

export interface OrderTotalItemInput {
  qty: number;
  unit_price?: number;
  unitPrice?: number;
}

export interface OrderTotalsResult {
  subtotal: number;
  discountPct: number;
  discountAmount: number;
  afterDiscount: number;
  vatPct: number;
  vatAmount: number;
  shippingFee: number;
  total: number;
}

/**
 * UT-ORD-01: Order / Provisional Slip totals calculation.
 * Computes line subtotals, discount (CK%), VAT (GTGT%) on post-discount subtotal, and shipping fee.
 */
export function calcOrderTotals(
  items: OrderTotalItemInput[],
  discountPct = 0,
  vatPct = 0,
  shippingFee = 0,
): OrderTotalsResult {
  if (discountPct < 0 || discountPct > 100) {
    throw new InventoryError("INVALID_DISCOUNT", "Discount percentage must be between 0 and 100.", 400);
  }
  if (vatPct < 0 || vatPct > 100) {
    throw new InventoryError("INVALID_VAT", "VAT percentage must be between 0 and 100.", 400);
  }
  if (shippingFee < 0) {
    throw new InventoryError("INVALID_SHIPPING", "Shipping fee cannot be negative.", 400);
  }

  const rawSubtotal = items.reduce((sum, item) => {
    const price = item.unit_price ?? item.unitPrice ?? 0;
    if (item.qty <= 0 || price < 0) {
      throw new InventoryError("INVALID_LINE_ITEM", "Order item qty must be > 0 and unit_price >= 0.", 400);
    }
    return sum + roundMoney(item.qty * price);
  }, 0);

  const subtotal = roundMoney(rawSubtotal);
  const discountAmount = roundMoney((subtotal * discountPct) / 100);
  const afterDiscount = subtotal - discountAmount;
  const vatAmount = roundMoney((afterDiscount * vatPct) / 100);
  const cleanShipping = roundMoney(shippingFee);
  const total = afterDiscount + vatAmount + cleanShipping;

  return {
    subtotal,
    discountPct,
    discountAmount,
    afterDiscount,
    vatPct,
    vatAmount,
    shippingFee: cleanShipping,
    total,
  };
}
