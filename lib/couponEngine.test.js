import { describe, it, expect } from 'vitest';
import { evaluateCoupon } from './couponEngine.js';

// A base free-room-delivery coupon (all restaurants, all cuisines, active).
const freeRoomCoupon = {
  id: 'c1',
  coupon_code: 'NIVA-FREE',
  coupon_name: 'Free Room Delivery',
  is_active: true,
  free_room_delivery: true,
  discount_type: null,
  discount_value: 0,
  restaurant_scope: 'all',
  cuisine_scope: 'all',
  min_order_value: 0,
};

const biryaniItem = { id: 'p1', category: 'Biryani', price: 150, quantity: 2, total: 300 };
const beverageItem = { id: 'p2', category: 'Beverages', price: 60, quantity: 1, total: 60 };

function ctx(overrides = {}) {
  return {
    items: [biryaniItem],
    foodSubtotal: 300,
    restaurantId: 'r1',
    deliveryType: 'room',
    roomDeliveryCharge: 29,
    now: new Date('2026-10-16T10:00:00+05:30'),
    perCustomerUsageCount: 0,
    globalUsageCount: 0,
    ...overrides,
  };
}

describe('evaluateCoupon — free room delivery', () => {
  it('zeroes the room delivery fee on an eligible room order and leaves food untouched', () => {
    const r = evaluateCoupon(freeRoomCoupon, ctx());
    expect(r.valid).toBe(true);
    expect(r.freeRoomDelivery).toBe(true);
    expect(r.roomDeliveryDiscount).toBe(29);
    expect(r.finalRoomDeliveryCharge).toBe(0);
    expect(r.foodDiscount).toBe(0); // food is NOT made free
    expect(r.benefitType).toBe('free_room_delivery');
  });

  it('rejects a free-room-delivery-only coupon on a NORMAL delivery order', () => {
    const r = evaluateCoupon(freeRoomCoupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0 }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('FREE_DELIVERY_WRONG_TYPE');
  });

  it('does not make a zero-fee room order falsely successful (no benefit)', () => {
    const r = evaluateCoupon(freeRoomCoupon, ctx({ roomDeliveryCharge: 0 }));
    // room fee already 0 → discount 0 → no benefit
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('NO_BENEFIT');
  });
});

describe('evaluateCoupon — eligibility gates', () => {
  it('rejects when below minimum order value', () => {
    const coupon = { ...freeRoomCoupon, min_order_value: 400 };
    const r = evaluateCoupon(coupon, ctx({ foodSubtotal: 300 }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('MIN_ORDER_NOT_MET');
  });

  it('accepts when at/above minimum order value', () => {
    const coupon = { ...freeRoomCoupon, min_order_value: 300 };
    const r = evaluateCoupon(coupon, ctx({ foodSubtotal: 300 }));
    expect(r.valid).toBe(true);
  });

  it('rejects an ineligible restaurant when scope is selected', () => {
    const coupon = { ...freeRoomCoupon, restaurant_scope: 'selected', applicable_restaurant_ids: ['rX'] };
    const r = evaluateCoupon(coupon, ctx({ restaurantId: 'r1' }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('RESTAURANT_NOT_ELIGIBLE');
  });

  it('accepts an eligible restaurant when scope is selected', () => {
    const coupon = { ...freeRoomCoupon, restaurant_scope: 'selected', applicable_restaurant_ids: ['r1'] };
    const r = evaluateCoupon(coupon, ctx({ restaurantId: 'r1' }));
    expect(r.valid).toBe(true);
  });

  it('rejects when a cart item is outside the selected cuisines (ALL-items rule)', () => {
    const coupon = { ...freeRoomCoupon, cuisine_scope: 'selected', applicable_cuisines: ['Biryani'] };
    const r = evaluateCoupon(coupon, ctx({ items: [biryaniItem, beverageItem], foodSubtotal: 360 }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('CUISINE_NOT_ELIGIBLE');
  });

  it('accepts when every cart item is within the selected cuisines (case-insensitive)', () => {
    const coupon = { ...freeRoomCoupon, cuisine_scope: 'selected', applicable_cuisines: ['biryani'] };
    const r = evaluateCoupon(coupon, ctx({ items: [biryaniItem], foodSubtotal: 300 }));
    expect(r.valid).toBe(true);
  });

  it('rejects an expired coupon', () => {
    const coupon = { ...freeRoomCoupon, end_date: '2020-01-01T00:00:00Z' };
    const r = evaluateCoupon(coupon, ctx());
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('EXPIRED');
  });

  it('rejects a disabled coupon', () => {
    const coupon = { ...freeRoomCoupon, is_active: false };
    const r = evaluateCoupon(coupon, ctx());
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('NOT_ACTIVE');
  });
});

describe('evaluateCoupon — usage limits', () => {
  it('rejects a single-use coupon already used by the customer', () => {
    const coupon = { ...freeRoomCoupon, single_use_per_customer: true };
    const r = evaluateCoupon(coupon, ctx({ perCustomerUsageCount: 1 }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('ALREADY_USED');
  });

  it('allows a single-use coupon on first use', () => {
    const coupon = { ...freeRoomCoupon, single_use_per_customer: true };
    const r = evaluateCoupon(coupon, ctx({ perCustomerUsageCount: 0 }));
    expect(r.valid).toBe(true);
  });

  it('rejects when global usage limit reached', () => {
    const coupon = { ...freeRoomCoupon, max_uses: 100 };
    const r = evaluateCoupon(coupon, ctx({ globalUsageCount: 100 }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('USAGE_LIMIT_REACHED');
  });
});

describe('evaluateCoupon — waive GST', () => {
  const gstCoupon = {
    id: 'g1', coupon_code: 'NOGST', is_active: true,
    waive_gst: true, free_room_delivery: false, discount_type: null, discount_value: 0,
    restaurant_scope: 'all', cuisine_scope: 'all', min_order_value: 0,
  };

  it('is valid as a standalone benefit on a normal delivery order', () => {
    const r = evaluateCoupon(gstCoupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0 }));
    expect(r.valid).toBe(true);
    expect(r.waiveGst).toBe(true);
    expect(r.foodDiscount).toBe(0);
    expect(r.roomDeliveryDiscount).toBe(0);
    expect(r.benefitType).toBe('waive_gst');
  });

  it('is valid on a room order too (benefit is order-level, not delivery-specific)', () => {
    const r = evaluateCoupon(gstCoupon, ctx());
    expect(r.valid).toBe(true);
    expect(r.waiveGst).toBe(true);
  });

  it('still enforces min order value', () => {
    const r = evaluateCoupon({ ...gstCoupon, min_order_value: 1000 }, ctx({ foodSubtotal: 300 }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('MIN_ORDER_NOT_MET');
  });

  it('combines with free room delivery', () => {
    const r = evaluateCoupon({ ...gstCoupon, free_room_delivery: true }, ctx());
    expect(r.valid).toBe(true);
    expect(r.waiveGst).toBe(true);
    expect(r.freeRoomDelivery).toBe(true);
    expect(r.benefitType).toBe('free_room_delivery+waive_gst');
  });
});

describe('evaluateCoupon — backward-compatible food discounts', () => {
  it('applies a percentage discount to the food subtotal (existing behaviour)', () => {
    const coupon = {
      id: 'c2', coupon_code: 'SAVE10', is_active: true,
      discount_type: 'percentage', discount_value: 10, coupon_type: 'pack',
    };
    const r = evaluateCoupon(coupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0 }));
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(30); // 10% of 300
    expect(r.roomDeliveryDiscount).toBe(0);
    expect(r.benefitType).toBe('discount');
  });

  it('applies a flat discount capped at the food subtotal', () => {
    const coupon = {
      id: 'c3', coupon_code: 'FLAT500', is_active: true,
      discount_type: 'flat', discount_value: 500, coupon_type: 'pack',
    };
    const r = evaluateCoupon(coupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0, foodSubtotal: 300 }));
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(300); // capped at subtotal, never negative/ free-over
  });

  it('combines free room delivery with a food discount', () => {
    const coupon = {
      ...freeRoomCoupon, discount_type: 'percentage', discount_value: 10, coupon_type: 'pack',
    };
    const r = evaluateCoupon(coupon, ctx());
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(30);
    expect(r.roomDeliveryDiscount).toBe(29);
    expect(r.benefitType).toBe('free_room_delivery+discount');
  });
});

describe('evaluateCoupon — NIVA Streak: max_discount cap', () => {
  it('caps a percentage discount at max_discount', () => {
    const coupon = {
      id: 's1', coupon_code: 'STREAK20', is_active: true,
      discount_type: 'percentage', discount_value: 20, max_discount: 50, coupon_type: 'pack',
    };
    // 20% of 300 = 60, but capped at ₹50.
    const r = evaluateCoupon(coupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0, foodSubtotal: 300 }));
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(50);
  });

  it('does not inflate a discount already below the cap', () => {
    const coupon = {
      id: 's2', coupon_code: 'STREAK20', is_active: true,
      discount_type: 'percentage', discount_value: 20, max_discount: 500, coupon_type: 'pack',
    };
    const r = evaluateCoupon(coupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0, foodSubtotal: 300 }));
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(60); // 20% of 300, under the ₹500 cap
  });

  it('leaves existing coupons (no max_discount) unchanged', () => {
    const coupon = {
      id: 's3', coupon_code: 'SAVE20', is_active: true,
      discount_type: 'percentage', discount_value: 20, coupon_type: 'pack',
    };
    const r = evaluateCoupon(coupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0, foodSubtotal: 300 }));
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(60);
  });
});

describe('evaluateCoupon — NIVA Streak: per-customer entitlement gating', () => {
  const streakCoupon = {
    id: 'sc1', coupon_code: 'STREAKWIN', is_active: true,
    discount_type: 'percentage', discount_value: 20, max_discount: 50, coupon_type: 'pack',
    requires_entitlement: true,
  };

  it('rejects a streak coupon with NO entitlement (locked)', () => {
    const r = evaluateCoupon(streakCoupon, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0, entitlement: null }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('COUPON_LOCKED');
  });

  it('rejects when the entitlement does not exist for this customer', () => {
    const r = evaluateCoupon(streakCoupon, ctx({
      deliveryType: 'normal', roomDeliveryCharge: 0,
      entitlement: { exists: false, expired: false, redeemed: false },
    }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('COUPON_LOCKED');
  });

  it('rejects an already-redeemed entitlement', () => {
    const r = evaluateCoupon(streakCoupon, ctx({
      deliveryType: 'normal', roomDeliveryCharge: 0,
      entitlement: { exists: true, expired: false, redeemed: true },
    }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('ALREADY_USED');
  });

  it('rejects an expired entitlement', () => {
    const r = evaluateCoupon(streakCoupon, ctx({
      deliveryType: 'normal', roomDeliveryCharge: 0,
      entitlement: { exists: true, expired: true, redeemed: false },
    }));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('EXPIRED');
  });

  it('applies the reward for a valid entitlement (capped discount)', () => {
    const r = evaluateCoupon(streakCoupon, ctx({
      deliveryType: 'normal', roomDeliveryCharge: 0, foodSubtotal: 300,
      entitlement: { exists: true, expired: false, redeemed: false },
    }));
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(50); // 20% of 300 = 60, capped at ₹50
    expect(r.benefitType).toBe('discount');
  });

  it('does NOT gate a normal coupon even if no entitlement is passed', () => {
    const normal = { ...streakCoupon, requires_entitlement: false };
    const r = evaluateCoupon(normal, ctx({ deliveryType: 'normal', roomDeliveryCharge: 0, entitlement: null }));
    expect(r.valid).toBe(true);
  });
});
