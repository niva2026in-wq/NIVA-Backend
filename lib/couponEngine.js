/**
 * couponEngine.js — single source of truth for coupon validation + benefit
 * calculation across ALL call sites (prepaid create-order, COD initiate, and
 * the customer-facing validate/preview endpoint).
 *
 * Previously the coupon apply logic was duplicated in three places with subtly
 * different behaviour. This module centralises it so the frontend is NEVER the
 * authority: the backend always re-validates against trusted DB data and
 * recomputes the discount + the room-delivery benefit.
 *
 * The core `evaluateCoupon` function is PURE (no I/O) so it can be unit-tested
 * deterministically. The caller is responsible for fetching the coupon row,
 * the trusted server-priced items (with DB category + restaurant), the
 * server-computed room-delivery charge, and the usage counts.
 *
 * FREE ROOM DELIVERY RULE (documented, enforced identically on client+server):
 *   • Only applies when delivery_type === 'room'. It zeroes the eligible
 *     room-delivery fee ONLY. It never reduces the food value.
 *   • Cuisine eligibility for an ORDER-LEVEL benefit: because the room-delivery
 *     fee is a single order-level charge that cannot be split per item, a
 *     coupon restricted to selected cuisines qualifies ONLY when EVERY item in
 *     the order belongs to an eligible cuisine. This prevents a customer from
 *     adding one eligible item to a large ineligible order to get free delivery.
 *   • Restaurant eligibility: NIVA Foods orders are single-restaurant, so the
 *     resolved order restaurant_id must be in the coupon's allowed set.
 */

const BENEFIT = {
  FREE_ROOM_DELIVERY: 'free_room_delivery',
  DISCOUNT: 'discount',
  BOTH: 'free_room_delivery+discount',
  NONE: 'none',
};

function toNumber(v, d = 0) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
}

/**
 * Normalise a coupon row so old rows (missing the new columns) behave exactly
 * as before: all restaurants, all cuisines, no free delivery, no min order.
 */
function normaliseCoupon(coupon) {
  return {
    id: coupon.id,
    code: coupon.coupon_code,
    name: coupon.coupon_name || coupon.coupon_code,
    isActive: coupon.is_active !== false,
    startDate: coupon.start_date ? new Date(coupon.start_date) : null,
    endDate: coupon.end_date ? new Date(coupon.end_date) : null,
    couponType: coupon.coupon_type || 'pack',
    discountType: coupon.discount_type || null,
    discountValue: toNumber(coupon.discount_value, 0),
    fixedComboPrice: coupon.fixed_combo_price != null ? toNumber(coupon.fixed_combo_price) : null,
    applicableProducts: Array.isArray(coupon.applicable_products) ? coupon.applicable_products.map(String) : [],
    freeRoomDelivery: coupon.free_room_delivery === true,
    waiveGst: coupon.waive_gst === true,
    restaurantScope: coupon.restaurant_scope === 'selected' ? 'selected' : 'all',
    applicableRestaurantIds: Array.isArray(coupon.applicable_restaurant_ids) ? coupon.applicable_restaurant_ids.map(String) : [],
    cuisineScope: coupon.cuisine_scope === 'selected' ? 'selected' : 'all',
    applicableCuisines: Array.isArray(coupon.applicable_cuisines) ? coupon.applicable_cuisines.map((c) => String(c).toLowerCase()) : [],
    // College eligibility: 'all' (default — every college) or 'selected' (only
    // the colleges in applicableCollegeIds). Defaults keep every existing coupon
    // valid for all colleges, so prior behaviour is unchanged.
    collegeScope: coupon.college_scope === 'selected' ? 'selected' : 'all',
    applicableCollegeIds: Array.isArray(coupon.applicable_college_ids) ? coupon.applicable_college_ids.map(String) : [],
    minOrderValue: toNumber(coupon.min_order_value, 0),
    maxOrderValue: coupon.max_order_value != null ? toNumber(coupon.max_order_value) : null,
    // Optional cap on the computed discount amount (₹). NULL/absent = no cap, so
    // every existing coupon (which never sets this) behaves exactly as before.
    maxDiscount: coupon.max_discount != null ? toNumber(coupon.max_discount) : null,
    singleUsePerCustomer: coupon.single_use_per_customer === true,
    perCustomerLimit: coupon.per_customer_limit != null ? parseInt(coupon.per_customer_limit, 10) : null,
    maxUses: coupon.max_uses != null ? parseInt(coupon.max_uses, 10) : null,
    // TRUE for NIVA Streak reward coupons: redeemable only by a customer who
    // holds a valid entitlement (passed via ctx.entitlement). FALSE for every
    // normal global promo code (the default), leaving their behaviour unchanged.
    requiresEntitlement: coupon.requires_entitlement === true,
  };
}

function invalid(errorCode, message) {
  return {
    valid: false,
    errorCode,
    message,
    foodDiscount: 0,
    roomDeliveryDiscount: 0,
    freeRoomDelivery: false,
    waiveGst: false,
    finalRoomDeliveryCharge: null,
    benefitType: BENEFIT.NONE,
    appliedCoupon: null,
  };
}

/**
 * Compute the food discount from a pack/combo/percentage/flat coupon against
 * the eligible items. Mirrors the previous inline behaviour so existing
 * discount coupons keep working identically.
 */
function computeFoodDiscount(c, items, foodSubtotal) {
  // COMBO: fixed price for a set of applicable products.
  if (c.couponType === 'combo' && c.applicableProducts.length > 0 && c.fixedComboPrice != null) {
    const comboIds = c.applicableProducts;
    const qtyById = {};
    for (const pid of comboIds) {
      const match = items.find((it) => String(it.id) === pid);
      qtyById[pid] = match ? toNumber(match.quantity, 0) : 0;
    }
    const numCombos = Math.min(...comboIds.map((pid) => qtyById[pid]));
    if (numCombos > 0) {
      const perSet = comboIds.reduce((sum, pid) => {
        const it = items.find((i) => String(i.id) === pid);
        return sum + (it ? toNumber(it.price) : 0);
      }, 0);
      const originalTotal = perSet * numCombos;
      const discountedTotal = c.fixedComboPrice * numCombos;
      return Math.max(0, originalTotal - discountedTotal);
    }
    return 0;
  }

  // PACK/percentage/flat: optionally restricted to applicable_products.
  let eligibleTotal = foodSubtotal;
  if (c.applicableProducts.length > 0) {
    eligibleTotal = items
      .filter((it) => c.applicableProducts.includes(String(it.id)))
      .reduce((sum, it) => sum + toNumber(it.total, toNumber(it.price) * toNumber(it.quantity, 1)), 0);
  }
  if (eligibleTotal <= 0 || !c.discountType) return 0;

  let discount;
  if (c.discountType === 'percentage') {
    discount = Math.min(Math.round((eligibleTotal * c.discountValue) / 100), eligibleTotal);
  } else {
    // flat
    discount = Math.min(c.discountValue, eligibleTotal);
  }
  // Apply the optional maximum-discount cap (NIVA Streak reward coupons). When
  // maxDiscount is null (all existing coupons) this is a no-op.
  if (c.maxDiscount != null && c.maxDiscount >= 0) {
    discount = Math.min(discount, c.maxDiscount);
  }
  return discount;
}

/**
 * PURE evaluation of a coupon against a fully-resolved, server-trusted context.
 *
 * @param {object} coupon  Raw coupon row from the DB.
 * @param {object} ctx
 *   @param {Array}  ctx.items            Server-priced line items:
 *                                        [{ id, category, price, quantity, total }]
 *   @param {number} ctx.foodSubtotal     Σ item.total (food only, pre-discount).
 *   @param {string|null} ctx.restaurantId Resolved single restaurant id (or null).
 *   @param {string} ctx.deliveryType     'room' | 'normal'.
 *   @param {number} ctx.roomDeliveryCharge Server-computed room-delivery fee.
 *   @param {Date}   ctx.now              Current time.
 *   @param {number} ctx.perCustomerUsageCount  Prior successful redemptions by this customer.
 *   @param {number} ctx.globalUsageCount       Prior successful redemptions globally.
 * @returns {object} evaluation result (see `invalid()` shape).
 */
function evaluateCoupon(coupon, ctx) {
  if (!coupon) return invalid('INVALID_CODE', 'Invalid coupon code.');

  const c = normaliseCoupon(coupon);
  const now = ctx.now || new Date();
  const items = Array.isArray(ctx.items) ? ctx.items : [];
  const foodSubtotal = toNumber(ctx.foodSubtotal, 0);
  const deliveryType = ctx.deliveryType === 'room' ? 'room' : 'normal';
  const roomDeliveryCharge = toNumber(ctx.roomDeliveryCharge, 0);

  // 1. Active
  if (!c.isActive) return invalid('NOT_ACTIVE', 'This coupon is not active.');

  // 1b. Per-customer entitlement (NIVA Streak reward coupons only).
  // A coupon flagged requires_entitlement is NOT a public promo code: it is only
  // redeemable by a customer who has unlocked it. The caller resolves the
  // entitlement row and passes ctx.entitlement = { exists, expired, redeemed }.
  // Normal global coupons leave requiresEntitlement false and skip this entirely.
  if (c.requiresEntitlement) {
    const ent = ctx.entitlement || null;
    if (!ent || !ent.exists) {
      return invalid('COUPON_LOCKED', 'This reward is not available on your account.');
    }
    if (ent.redeemed) {
      return invalid('ALREADY_USED', 'You have already used this reward.');
    }
    if (ent.expired) {
      return invalid('EXPIRED', 'This reward has expired.');
    }
  }

  // 2. Validity window
  if (c.startDate && now < c.startDate) return invalid('NOT_STARTED', 'This coupon is not active yet.');
  if (c.endDate && now > c.endDate) return invalid('EXPIRED', 'This coupon has expired.');

  // 2b. College eligibility. A 'selected' coupon is valid ONLY for a customer
  // whose resolved college is in the allowed set — this keeps one college's
  // promo from being redeemed by another college. 'all' (default) skips this.
  if (c.collegeScope === 'selected') {
    const cid = ctx.collegeId != null ? String(ctx.collegeId) : null;
    if (!cid || !c.applicableCollegeIds.includes(cid)) {
      return invalid('COLLEGE_NOT_ELIGIBLE', 'This coupon is not valid for your college.');
    }
  }

  // 3. Global usage limit
  if (c.maxUses != null && toNumber(ctx.globalUsageCount, 0) >= c.maxUses) {
    return invalid('USAGE_LIMIT_REACHED', 'This coupon has reached its usage limit.');
  }

  // 4. Per-customer limits
  const perCustomer = toNumber(ctx.perCustomerUsageCount, 0);
  if (c.singleUsePerCustomer && perCustomer >= 1) {
    return invalid('ALREADY_USED', 'You have already used this coupon.');
  }
  if (c.perCustomerLimit != null && perCustomer >= c.perCustomerLimit) {
    return invalid('PER_CUSTOMER_LIMIT', 'You have reached the usage limit for this coupon.');
  }

  // 5. Minimum / maximum qualifying FOOD order value
  if (c.minOrderValue > 0 && foodSubtotal < c.minOrderValue) {
    return invalid('MIN_ORDER_NOT_MET', `Add items worth ₹${(c.minOrderValue - foodSubtotal).toFixed(2)} more. Minimum food order for this coupon is ₹${c.minOrderValue}.`);
  }
  if (c.maxOrderValue != null && foodSubtotal > c.maxOrderValue) {
    return invalid('MAX_ORDER_EXCEEDED', `This coupon applies to food orders up to ₹${c.maxOrderValue}.`);
  }

  // 6. Restaurant eligibility (single-restaurant order model)
  if (c.restaurantScope === 'selected') {
    if (!ctx.restaurantId || !c.applicableRestaurantIds.includes(String(ctx.restaurantId))) {
      return invalid('RESTAURANT_NOT_ELIGIBLE', 'This coupon is not valid for this restaurant.');
    }
  }

  // 7. Cuisine/category eligibility — ALL items must be eligible (order-level benefit)
  if (c.cuisineScope === 'selected') {
    const allEligible = items.length > 0 && items.every((it) =>
      c.applicableCuisines.includes(String(it.category || '').toLowerCase())
    );
    if (!allEligible) {
      return invalid('CUISINE_NOT_ELIGIBLE', 'This coupon is not valid for these items.');
    }
  }

  // 8. Compute benefits
  const foodDiscount = computeFoodDiscount(c, items, foodSubtotal);
  const waiveGst = c.waiveGst === true;

  let freeRoomDelivery = false;
  let roomDeliveryDiscount = 0;
  if (c.freeRoomDelivery) {
    if (deliveryType === 'room') {
      freeRoomDelivery = true;
      roomDeliveryDiscount = roomDeliveryCharge; // zero out the eligible fee
    } else if (foodDiscount <= 0 && !waiveGst) {
      // Free-room-delivery-only coupon on a non-room order with no other benefit.
      return invalid('FREE_DELIVERY_WRONG_TYPE', 'Free room delivery is only available for Room Delivery orders.');
    }
  }

  if (foodDiscount <= 0 && roomDeliveryDiscount <= 0 && !waiveGst) {
    return invalid('NO_BENEFIT', 'This coupon does not apply to your order.');
  }

  const finalRoomDeliveryCharge = Math.max(0, roomDeliveryCharge - roomDeliveryDiscount);

  const benefits = [];
  if (freeRoomDelivery) benefits.push('free_room_delivery');
  if (waiveGst) benefits.push('waive_gst');
  if (foodDiscount > 0) benefits.push('discount');
  const benefitType = benefits.length ? benefits.join('+') : BENEFIT.NONE;

  return {
    valid: true,
    errorCode: null,
    message: 'Coupon applied.',
    foodDiscount,
    roomDeliveryDiscount,
    freeRoomDelivery,
    waiveGst,
    finalRoomDeliveryCharge,
    benefitType,
    appliedCoupon: {
      id: c.id,
      code: c.code,
      name: c.name,
      benefitType,
      discountType: c.discountType,
      discountValue: c.discountValue,
      foodDiscount,
      roomDeliveryDiscount,
      freeRoomDelivery,
      waiveGst,
      originalRoomDeliveryCharge: roomDeliveryCharge,
      finalRoomDeliveryCharge,
    },
  };
}

module.exports = {
  BENEFIT,
  normaliseCoupon,
  computeFoodDiscount,
  evaluateCoupon,
};
