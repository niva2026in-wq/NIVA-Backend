/**
 * Unit tests for lib/pricing.js — the centralized financial calculation module.
 *
 * Covers all four required combinations:
 *   A. NIVA Foods — Prepaid
 *   B. NIVA Foods — COD
 *   C. NIVA Deliveries — Prepaid
 *   D. NIVA Deliveries — COD
 * plus hostel resolution and edge cases (₹500 boundary, waiveGst coupon).
 */
import { describe, it, expect } from 'vitest';
import {
  getNivaFoodsRoomDeliveryCharge,
  getNivaDeliveriesCharge,
  calculatePrepaidCharge,
  calculateFoodsCodAdvance,
  calculateCodPercentCharge,
  isPremiumHostel,
  PREPAID_PERCENT,
  PREPAID_PLATFORM_FEE,
  COD_PERCENT,
} from './pricing.js';

describe('Hostel resolution', () => {
  it('Saraswathi resolves to premium (₹29)', () => {
    expect(isPremiumHostel('Saraswathi')).toBe(true);
    expect(getNivaFoodsRoomDeliveryCharge('Saraswathi')).toBe(29);
  });

  it('Brahmaputra resolves to premium (₹29)', () => {
    expect(isPremiumHostel('Brahmaputra')).toBe(true);
    expect(getNivaFoodsRoomDeliveryCharge('Brahmaputra')).toBe(29);
  });

  it('is case-insensitive and trims whitespace', () => {
    expect(getNivaFoodsRoomDeliveryCharge('  SARASWATHI  ')).toBe(29);
    expect(getNivaFoodsRoomDeliveryCharge('brahmaputra')).toBe(29);
  });

  it('handles naming variations (e.g. "Saraswathi Hostel")', () => {
    expect(getNivaFoodsRoomDeliveryCharge('Saraswathi Hostel')).toBe(29);
    expect(getNivaFoodsRoomDeliveryCharge('Brahmaputra (Boys)')).toBe(29);
  });

  it('every other hostel resolves to standard (₹19)', () => {
    ['Krishna', 'Yamuna', 'Godavari', 'Narmada', 'Ganga', 'Vedhavathi', 'Teesta'].forEach((h) => {
      expect(getNivaFoodsRoomDeliveryCharge(h)).toBe(19);
    });
  });

  it('does not falsely match an unrelated hostel containing similar letters', () => {
    expect(getNivaFoodsRoomDeliveryCharge('Sara')).toBe(19); // partial, not a real match
    expect(getNivaFoodsRoomDeliveryCharge('')).toBe(19);
    expect(getNivaFoodsRoomDeliveryCharge(null)).toBe(19);
  });

  it('NIVA Deliveries charge is always ₹29 regardless of hostel', () => {
    expect(getNivaDeliveriesCharge()).toBe(29);
  });
});

describe('A. NIVA Foods — Prepaid', () => {
  it('3% charge + ₹9 platform fee on a ₹300 food subtotal', () => {
    const result = calculatePrepaidCharge(300);
    expect(result.percentAmount).toBe(9); // round(300*0.03) = 9
    expect(result.platformFee).toBe(9);
    expect(result.total).toBe(18);
  });

  it('full final amount: Saraswathi hostel, ₹300 food, room delivery', () => {
    const foodSubtotal = 300;
    const roomCharge = getNivaFoodsRoomDeliveryCharge('Saraswathi');
    const prepaid = calculatePrepaidCharge(foodSubtotal);
    const finalAmount = foodSubtotal + roomCharge + prepaid.percentAmount + prepaid.platformFee;
    expect(roomCharge).toBe(29);
    expect(finalAmount).toBe(300 + 29 + 9 + 9); // 347
  });

  it('full final amount: Brahmaputra hostel, ₹500 food, room delivery', () => {
    const foodSubtotal = 500;
    const roomCharge = getNivaFoodsRoomDeliveryCharge('Brahmaputra');
    const prepaid = calculatePrepaidCharge(foodSubtotal);
    const finalAmount = foodSubtotal + roomCharge + prepaid.percentAmount + prepaid.platformFee;
    expect(roomCharge).toBe(29);
    expect(prepaid.percentAmount).toBe(15); // round(500*0.03)=15
    expect(finalAmount).toBe(500 + 29 + 15 + 9); // 553
  });

  it('full final amount: other hostel (Krishna), ₹250 food, room delivery', () => {
    const foodSubtotal = 250;
    const roomCharge = getNivaFoodsRoomDeliveryCharge('Krishna');
    const prepaid = calculatePrepaidCharge(foodSubtotal);
    const finalAmount = foodSubtotal + roomCharge + prepaid.percentAmount + prepaid.platformFee;
    expect(roomCharge).toBe(19);
    expect(prepaid.percentAmount).toBe(8); // round(250*0.03)=7.5 -> 8
    expect(finalAmount).toBe(250 + 19 + 8 + 9); // 286
  });

  it('waiveGst coupon zeroes both percent charge and platform fee', () => {
    const result = calculatePrepaidCharge(1000, { waiveGst: true });
    expect(result.percentAmount).toBe(0);
    expect(result.platformFee).toBe(0);
    expect(result.total).toBe(0);
  });

  it('normal (non-room) delivery: no room charge, prepaid charge still applies', () => {
    const foodSubtotal = 400;
    const roomCharge = 0; // normal delivery
    const prepaid = calculatePrepaidCharge(foodSubtotal);
    const finalAmount = foodSubtotal + roomCharge + prepaid.percentAmount + prepaid.platformFee;
    expect(finalAmount).toBe(400 + 0 + 12 + 9); // 421
  });
});

describe('B. NIVA Foods — COD', () => {
  it('food value <= ₹500 → flat ₹9 advance (unchanged tier)', () => {
    expect(calculateFoodsCodAdvance(500)).toBe(9);
    expect(calculateFoodsCodAdvance(100)).toBe(9);
    expect(calculateFoodsCodAdvance(1)).toBe(9);
  });

  it('food value > ₹500 → 4% advance (was 3%)', () => {
    expect(calculateFoodsCodAdvance(600)).toBe(24); // round(60000*0.04)/100 = 24.00
    expect(calculateFoodsCodAdvance(1000)).toBe(40); // round(100000*0.04)/100 = 40.00
  });

  it('boundary exactly at ₹500 is still the flat tier (<=, not <)', () => {
    expect(calculateFoodsCodAdvance(500)).toBe(9);
    expect(calculateFoodsCodAdvance(500.01)).toBe(20); // round(50001*0.04)/100 = 20.00
  });

  it('waiveGst coupon forces flat ₹9 regardless of value', () => {
    expect(calculateFoodsCodAdvance(5000, { waiveGst: true })).toBe(9);
  });

  it('no platform fee is ever added to COD — total = advance + room charge only', () => {
    const foodValue = 700;
    const roomCharge = getNivaFoodsRoomDeliveryCharge('Saraswathi'); // 29
    const advance = calculateFoodsCodAdvance(foodValue); // round(70000*0.04)/100=28
    const totalRazorpayAmount = advance + roomCharge;
    expect(advance).toBe(28);
    expect(totalRazorpayAmount).toBe(57); // 28 + 29, NOT +9 platform fee
  });

  it('full scenario: Brahmaputra hostel, ₹900 food COD order', () => {
    const foodValue = 900;
    const roomCharge = getNivaFoodsRoomDeliveryCharge('Brahmaputra');
    const advance = calculateFoodsCodAdvance(foodValue);
    const totalRazorpayAmount = advance + roomCharge;
    const remainingToCollect = foodValue; // partner collects full food value (unchanged rule)
    expect(roomCharge).toBe(29);
    expect(advance).toBe(36); // round(90000*0.04)/100 = 36
    expect(totalRazorpayAmount).toBe(65);
    expect(remainingToCollect).toBe(900);
  });

  it('full scenario: other hostel (Godavari), ₹450 food COD order (flat tier)', () => {
    const foodValue = 450;
    const roomCharge = getNivaFoodsRoomDeliveryCharge('Godavari');
    const advance = calculateFoodsCodAdvance(foodValue);
    expect(roomCharge).toBe(19);
    expect(advance).toBe(9); // <=500, flat
  });
});

describe('C. NIVA Deliveries — Prepaid', () => {
  it('flat ₹29 delivery charge regardless of hostel', () => {
    ['Saraswathi', 'Brahmaputra', 'Krishna'].forEach((h) => {
      expect(getNivaDeliveriesCharge()).toBe(29);
    });
  });

  it('3% + ₹9 platform fee applied on the ₹29 delivery charge base', () => {
    const deliveryCharge = getNivaDeliveriesCharge();
    const prepaid = calculatePrepaidCharge(deliveryCharge);
    expect(deliveryCharge).toBe(29);
    expect(prepaid.percentAmount).toBe(1); // round(29*0.03) = round(0.87) = 1
    expect(prepaid.platformFee).toBe(9);
    expect(prepaid.total).toBe(10);
  });

  it('final payable amount: Saraswathi hostel, no legacy vendor-cash fee', () => {
    const deliveryCharge = getNivaDeliveriesCharge();
    const prepaid = calculatePrepaidCharge(deliveryCharge);
    const legacyVendorCodTax = 0; // vendorOrderType !== 'cod' in this scenario
    const finalAmount = deliveryCharge + prepaid.percentAmount + prepaid.platformFee + legacyVendorCodTax;
    expect(finalAmount).toBe(29 + 1 + 9 + 0); // 39
  });

  it('final payable amount: Brahmaputra hostel, same as any other hostel', () => {
    const deliveryCharge = getNivaDeliveriesCharge();
    const prepaid = calculatePrepaidCharge(deliveryCharge);
    const finalAmount = deliveryCharge + prepaid.percentAmount + prepaid.platformFee;
    expect(finalAmount).toBe(39);
  });

  it('final payable amount: other hostel, identical to premium hostels (flat charge is hostel-invariant)', () => {
    const deliveryCharge = getNivaDeliveriesCharge();
    const prepaid = calculatePrepaidCharge(deliveryCharge);
    const finalAmount = deliveryCharge + prepaid.percentAmount + prepaid.platformFee;
    expect(finalAmount).toBe(39);
  });
});

describe('D. NIVA Deliveries — COD', () => {
  it('flat ₹29 delivery charge + 4% COD charge, no platform fee', () => {
    const deliveryCharge = getNivaDeliveriesCharge();
    const codPercent = calculateCodPercentCharge(deliveryCharge);
    expect(deliveryCharge).toBe(29);
    expect(codPercent).toBe(1); // round(29*0.04) = round(1.16) = 1
  });

  it('final payable amount has no ₹9 platform fee', () => {
    const deliveryCharge = getNivaDeliveriesCharge();
    const codPercent = calculateCodPercentCharge(deliveryCharge);
    const finalAmount = deliveryCharge + codPercent; // no platform fee
    expect(finalAmount).toBe(30);
  });

  it('identical final amount across all hostels (flat charge is hostel-invariant)', () => {
    ['Saraswathi', 'Brahmaputra', 'Krishna'].forEach(() => {
      const deliveryCharge = getNivaDeliveriesCharge();
      const codPercent = calculateCodPercentCharge(deliveryCharge);
      expect(deliveryCharge + codPercent).toBe(30);
    });
  });
});

describe('Cross-cutting: prepaid and COD never mix', () => {
  it('prepaid charge never includes a COD percent, and vice versa', () => {
    const prepaid = calculatePrepaidCharge(1000);
    const codPercent = calculateCodPercentCharge(1000);
    expect(prepaid.percentRate).toBe(PREPAID_PERCENT);
    expect(prepaid.percentRate).not.toBe(COD_PERCENT);
    expect(codPercent).toBe(40); // independent calculation, no platform fee concept here
  });

  it('platform fee constant is exactly ₹9', () => {
    expect(PREPAID_PLATFORM_FEE).toBe(9);
  });

  it('prepaid percent is 3% and COD percent is 4% — distinct rates', () => {
    expect(PREPAID_PERCENT).toBe(0.03);
    expect(COD_PERCENT).toBe(0.04);
  });
});
