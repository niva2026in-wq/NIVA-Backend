/**
 * couponRedemption.js — DB-aware wrapper around the pure couponEngine.
 *
 * Responsibilities:
 *   • applyCouponServerSide(): fetch the coupon, enrich the server-trusted
 *     items with their DB category, resolve the order restaurant, count prior
 *     redemptions (per-customer + global), then run the pure evaluateCoupon.
 *     Returns a normalized result the three checkout call sites can share.
 *   • recordRedemption(): idempotently persist a coupon_redemptions ledger row
 *     for a created order and atomically bump coupons.times_used. Safe against
 *     webhook/verify retries via the UNIQUE(order_id, coupon_id) index.
 *
 * Every DB feature introduced by migration 017 is accessed defensively: if the
 * migration has not yet been applied (missing table/columns), the helpers
 * degrade gracefully instead of throwing, so existing checkout keeps working.
 */

const { evaluateCoupon } = require('./couponEngine');
const { resolveRestaurantFromItems } = require('./orderRestaurantResolver');

/**
 * Attach DB category to each server-verified item (never trust client category).
 */
async function enrichItemsWithCategory(supabase, items) {
  const ids = items.map((i) => i.id).filter(Boolean);
  if (ids.length === 0) return items.map((i) => ({ ...i, category: null }));
  const catById = {};
  try {
    const { data } = await supabase
      .from('menu_items')
      .select('id, category, restaurant_id')
      .in('id', ids);
    (data || []).forEach((m) => { catById[String(m.id)] = m; });
  } catch { /* table/column missing — treat as uncategorised */ }
  return items.map((i) => ({
    ...i,
    category: catById[String(i.id)]?.category || null,
    restaurant_id: catById[String(i.id)]?.restaurant_id || i.restaurant_id || null,
    total: i.total != null ? i.total : (parseFloat(i.price) || 0) * (parseInt(i.quantity, 10) || 1),
  }));
}

/**
 * Count prior successful redemptions for usage-limit enforcement.
 * Returns { perCustomer, global }. Degrades to zeros if the ledger is missing.
 */
async function countRedemptions(supabase, couponId, customerId) {
  const result = { perCustomer: 0, global: 0 };
  if (!couponId) return result;
  try {
    const globalQ = await supabase
      .from('coupon_redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('coupon_id', couponId);
    result.global = globalQ.count || 0;

    if (customerId) {
      const custQ = await supabase
        .from('coupon_redemptions')
        .select('id', { count: 'exact', head: true })
        .eq('coupon_id', couponId)
        .eq('customer_id', customerId);
      result.perCustomer = custQ.count || 0;
    }
  } catch { /* ledger table missing — no prior usage */ }
  return result;
}

/**
 * Validate + evaluate a coupon against trusted server data.
 *
 * @returns {object}
 *   { applied: false }                              — no coupon code provided
 *   { applied: false, error: { code, message } }    — coupon invalid (caller should 400)
 *   { applied: true, discountAmount, roomDeliveryDiscount, freeRoomDelivery,
 *     finalRoomDeliveryCharge, appliedCoupon, couponRow }
 */
async function applyCouponServerSide(supabase, {
  couponCode,
  verifiedItems,
  serverCalculatedTotal,
  deliveryType,
  roomDeliveryCharge,
  customerId,
  restaurantId: knownRestaurantId,
}) {
  if (!couponCode || !String(couponCode).trim()) {
    return { applied: false };
  }

  const code = String(couponCode).trim().toUpperCase();

  const { data: coupon } = await supabase
    .from('coupons')
    .select('*')
    .eq('coupon_code', code)
    .maybeSingle();

  if (!coupon) {
    return { applied: false, error: { code: 'INVALID_CODE', message: 'Invalid coupon code.' } };
  }

  const items = await enrichItemsWithCategory(supabase, verifiedItems || []);

  let restaurantId = knownRestaurantId || null;
  if (!restaurantId) {
    try {
      const resolved = await resolveRestaurantFromItems(items);
      restaurantId = resolved?.restaurantId || null;
    } catch { /* leave null */ }
  }

  const counts = await countRedemptions(supabase, coupon.id, customerId);

  const result = evaluateCoupon(coupon, {
    items,
    foodSubtotal: serverCalculatedTotal,
    restaurantId,
    deliveryType,
    roomDeliveryCharge,
    now: new Date(),
    perCustomerUsageCount: counts.perCustomer,
    globalUsageCount: counts.global,
  });

  if (!result.valid) {
    return { applied: false, error: { code: result.errorCode, message: result.message } };
  }

  return {
    applied: true,
    couponRow: coupon,
    discountAmount: result.foodDiscount,
    roomDeliveryDiscount: result.roomDeliveryDiscount,
    freeRoomDelivery: result.freeRoomDelivery,
    waiveGst: result.waiveGst,
    finalRoomDeliveryCharge: result.finalRoomDeliveryCharge,
    benefitType: result.benefitType,
    appliedCoupon: result.appliedCoupon,
  };
}

/**
 * Idempotently record a redemption for a created order and bump global usage.
 * Reads the benefit snapshot carried on the order/pending row. Never throws —
 * redemption bookkeeping must never break order creation.
 *
 * @param {object} order  The persisted order row (needs id, customer_id,
 *                         coupon_code, coupon_discount, coupon_room_discount,
 *                         coupon_free_room_delivery, original_room_delivery_charge,
 *                         razorpay_order_id).
 */
async function recordRedemption(supabase, order) {
  try {
    if (!order || !order.coupon_code) return;

    // Resolve coupon id from the code (snapshot stores the code).
    const { data: coupon } = await supabase
      .from('coupons')
      .select('id')
      .eq('coupon_code', String(order.coupon_code).toUpperCase())
      .maybeSingle();

    const couponId = coupon?.id || null;

    const foodDiscount = parseFloat(order.coupon_discount) || 0;
    const roomDiscount = parseFloat(order.coupon_room_discount) || 0;
    const freeRoom = order.coupon_free_room_delivery === true;
    let benefitType = 'discount';
    if (freeRoom && foodDiscount > 0) benefitType = 'free_room_delivery+discount';
    else if (freeRoom) benefitType = 'free_room_delivery';

    // Idempotent insert — the UNIQUE(order_id, coupon_id) index dedupes retries.
    const { error: insErr } = await supabase
      .from('coupon_redemptions')
      .insert([{
        coupon_id: couponId,
        coupon_code: order.coupon_code,
        customer_id: order.customer_id || null,
        order_id: order.id,
        razorpay_order_id: order.razorpay_order_id || null,
        benefit_type: benefitType,
        food_discount: foodDiscount,
        room_delivery_discount: roomDiscount,
        original_room_delivery_charge: parseFloat(order.original_room_delivery_charge) || 0,
        free_room_delivery: freeRoom,
      }]);

    // 23505 = unique_violation → already recorded, which is the desired no-op.
    if (insErr && insErr.code !== '23505') {
      console.warn('[COUPON] redemption insert failed (non-fatal):', insErr.message);
      return;
    }
    if (insErr && insErr.code === '23505') {
      return; // already counted — do NOT double-increment usage
    }

    // Bump global usage counter atomically via RPC; fall back to read+write.
    if (couponId) {
      const { error: rpcErr } = await supabase.rpc('increment_coupon_usage', { p_coupon_id: couponId });
      if (rpcErr) {
        const { data: row } = await supabase.from('coupons').select('times_used').eq('id', couponId).maybeSingle();
        await supabase.from('coupons').update({ times_used: (row?.times_used || 0) + 1 }).eq('id', couponId);
      }
    }
  } catch (e) {
    console.warn('[COUPON] recordRedemption error (non-fatal):', e.message);
  }
}

module.exports = {
  applyCouponServerSide,
  recordRedemption,
  enrichItemsWithCategory,
  countRedemptions,
};
