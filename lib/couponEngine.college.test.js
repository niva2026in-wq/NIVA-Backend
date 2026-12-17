/**
 * couponEngine — college eligibility gate (migration 040).
 *
 * Proves one college's 'selected' coupon cannot be redeemed by another college,
 * while an 'all' coupon stays valid everywhere (prior behaviour unchanged).
 */
import { describe, it, expect } from 'vitest';
import { evaluateCoupon } from './couponEngine.js';

const C1 = '11111111-1111-1111-1111-111111111111';
const C2 = '22222222-2222-2222-2222-222222222222';

// A minimal, currently-valid flat-discount coupon (produces a ₹10 food discount).
function flatCoupon(extra = {}) {
  return {
    id: 'cpn-1',
    coupon_code: 'SAVE10',
    is_active: true,
    discount_type: 'flat',
    discount_value: 10,
    ...extra,
  };
}

const baseCtx = (collegeId) => ({
  items: [{ id: 'i1', category: 'Biryani', price: 100, quantity: 1, total: 100 }],
  foodSubtotal: 100,
  restaurantId: 'r1',
  collegeId,
  deliveryType: 'normal',
  roomDeliveryCharge: 0,
  now: new Date(),
  perCustomerUsageCount: 0,
  globalUsageCount: 0,
});

describe('coupon college eligibility', () => {
  it("'selected' coupon is VALID for a customer in an allowed college", () => {
    const r = evaluateCoupon(flatCoupon({ college_scope: 'selected', applicable_college_ids: [C1] }), baseCtx(C1));
    expect(r.valid).toBe(true);
    expect(r.foodDiscount).toBe(10);
  });

  it("'selected' coupon is REJECTED for a customer in a different college", () => {
    const r = evaluateCoupon(flatCoupon({ college_scope: 'selected', applicable_college_ids: [C1] }), baseCtx(C2));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('COLLEGE_NOT_ELIGIBLE');
  });

  it("'selected' coupon is REJECTED when the customer's college is unknown", () => {
    const r = evaluateCoupon(flatCoupon({ college_scope: 'selected', applicable_college_ids: [C1] }), baseCtx(null));
    expect(r.valid).toBe(false);
    expect(r.errorCode).toBe('COLLEGE_NOT_ELIGIBLE');
  });

  it("'all' (default) coupon is VALID for every college", () => {
    expect(evaluateCoupon(flatCoupon(), baseCtx(C1)).valid).toBe(true);
    expect(evaluateCoupon(flatCoupon(), baseCtx(C2)).valid).toBe(true);
    expect(evaluateCoupon(flatCoupon({ college_scope: 'all' }), baseCtx(null)).valid).toBe(true);
  });

  it('a multi-college selected coupon is valid for each listed college only', () => {
    const c = flatCoupon({ college_scope: 'selected', applicable_college_ids: [C1, C2] });
    expect(evaluateCoupon(c, baseCtx(C1)).valid).toBe(true);
    expect(evaluateCoupon(c, baseCtx(C2)).valid).toBe(true);
    expect(evaluateCoupon(c, baseCtx('33333333-3333-3333-3333-333333333333')).valid).toBe(false);
  });
});
