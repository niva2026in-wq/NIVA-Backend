import { describe, it, expect } from 'vitest';
import { orderFoodValue, computeRevenue, CANCELLED_STATUSES } from './analyticsRevenue.js';

describe('orderFoodValue', () => {
  it('uses food_amount when present (prepaid new order)', () => {
    expect(orderFoodValue({ food_amount: 300, total_amount: 335, room_delivery_charge: 29, payment_method: 'razorpay' })).toBe(300);
  });

  it('uses food_amount for a COD order (NOT the tiny advance in total_amount)', () => {
    // COD: customer paid ₹9 advance online; food value is ₹420.
    const o = { food_amount: 420, total_amount: 9, room_delivery_charge: 0, cod_tax: 9, payment_method: 'cod' };
    expect(orderFoodValue(o)).toBe(420);
  });

  it('derives food for a legacy prepaid order with food_amount=0', () => {
    // total = food + delivery + 2% GST. food=300, delivery=29, gst=6 → total=335
    const o = { food_amount: 0, total_amount: 335, room_delivery_charge: 29, cod_tax: 0, payment_method: 'razorpay' };
    // (335 - 29) / 1.02 = 300.0
    expect(orderFoodValue(o)).toBeCloseTo(300, 1);
  });

  it('derives food for a legacy COD order with food_amount=0', () => {
    const o = { food_amount: 0, total_amount: 9, room_delivery_charge: 0, cod_tax: 9, payment_method: 'cod' };
    expect(orderFoodValue(o)).toBe(0);
  });
});

describe('computeRevenue', () => {
  const orders = [
    { food_amount: 300, room_delivery_charge: 29, status: 'delivered', payment_method: 'razorpay', total_amount: 335 },
    { food_amount: 420, room_delivery_charge: 0, status: 'placed', payment_method: 'cod', total_amount: 9, cod_tax: 9 },
    { food_amount: 500, room_delivery_charge: 55, status: 'cancelled', payment_method: 'razorpay', total_amount: 566 }, // excluded
  ];

  it('sums food value + delivery for non-cancelled orders only', () => {
    const r = computeRevenue(orders);
    // food: 300 + 420 = 720 ; delivery: 29 + 0 = 29 ; cancelled row excluded
    expect(r.grossFoodValue).toBe(720);
    expect(r.deliveryRevenue).toBe(29);
    expect(r.totalRevenue).toBe(749);
  });

  it('does NOT use raw total_amount (which would understate COD by ~₹411)', () => {
    const r = computeRevenue(orders);
    const naiveTotalAmountSum = 335 + 9; // the OLD buggy definition for non-cancelled
    expect(r.totalRevenue).toBeGreaterThan(naiveTotalAmountSum);
  });

  it('treats rejected as cancelled', () => {
    expect(CANCELLED_STATUSES.has('rejected')).toBe(true);
    const r = computeRevenue([{ food_amount: 100, room_delivery_charge: 10, status: 'rejected' }]);
    expect(r.totalRevenue).toBe(0);
  });
});
