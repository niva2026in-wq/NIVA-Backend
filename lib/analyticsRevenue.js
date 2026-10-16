/**
 * analyticsRevenue.js — pure, testable financial helpers for admin analytics.
 *
 * Centralises the ONE definition of "food value" and "revenue" so every
 * analytics surface (overview cards, charts, comparison) agrees and so the
 * logic can be unit-tested against a direct calculation.
 */

// Orders in these statuses are excluded from revenue (never collected).
const CANCELLED_STATUSES = new Set(['cancelled', 'rejected']);

/**
 * Food/product-only value for one order — EXCLUDES 2% GST and delivery fee.
 *   • COD: `food_amount` holds the true food value (total_amount is only the
 *     small online advance), so never use total_amount for COD.
 *   • Prepaid (new): food_amount is stored correctly.
 *   • Prepaid (legacy, food_amount = 0): derive it from total_amount by removing
 *     the delivery fee + COD tax column and un-applying the 2% GST.
 */
function orderFoodValue(o) {
  const food = parseFloat(o.food_amount);
  if (food > 0) return food;
  const tot = parseFloat(o.total_amount) || 0;
  const del = parseFloat(o.room_delivery_charge) || 0;
  const tax = parseFloat(o.cod_tax) || 0;
  if (o.payment_method === 'cod') return Math.max(0, tot - del - tax);
  const afterDel = tot - del - tax;
  return Math.max(0, Math.round((afterDel / 1.02) * 100) / 100);
}

/**
 * Total Revenue = Σ(food value) + Σ(delivery fee) over NON-CANCELLED orders.
 * Returns a breakdown so callers can show the components.
 */
function computeRevenue(orders) {
  let grossFoodValue = 0;
  let deliveryRevenue = 0;
  for (const o of orders || []) {
    if (CANCELLED_STATUSES.has(o.status)) continue;
    grossFoodValue += orderFoodValue(o);
    deliveryRevenue += parseFloat(o.room_delivery_charge) || 0;
  }
  return {
    grossFoodValue: Number(grossFoodValue.toFixed(2)),
    deliveryRevenue: Number(deliveryRevenue.toFixed(2)),
    totalRevenue: Number((grossFoodValue + deliveryRevenue).toFixed(2)),
  };
}

module.exports = { CANCELLED_STATUSES, orderFoodValue, computeRevenue };
