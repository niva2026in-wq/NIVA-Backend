/**
 * Unit tests for the Block Delivery + Price Controller additions to lib/pricing.js.
 *
 * Covers every pricing boundary and safeguard called out in the spec:
 *   - Block delivery fee tiers for all five seeded blocks
 *   - Server-side packet counting from cart quantities
 *   - Reversible, non-compounding menu price adjustments (fixed + percent)
 *   - GST + handling charge (config-driven, default off)
 *   - Config-aware prepaid / COD charges keep their existing defaults
 */
import { describe, it, expect } from 'vitest';
import {
  calculatePacketCount,
  calculateBlockDeliveryCharge,
  computeEffectivePrice,
  calculateGst,
  calculateHandlingCharge,
  calculatePrepaidCharge,
  calculateFoodsCodAdvance,
} from './pricing.js';

// The five seeded blocks (mirrors migration 023 delivery_blocks seed).
const V_BLOCK = { name: 'V-Block', fee_upto: 9, fee_above: 19, packet_threshold: 4 };
const SR_BLOCK = { name: 'SR-Block', fee_upto: 9, fee_above: 19, packet_threshold: 4 };
const X_LAB = { name: 'X-Lab', fee_upto: 9, fee_above: 19, packet_threshold: 4 };
const CV_RAMAN = { name: 'CV Raman', fee_upto: 19, fee_above: 29, packet_threshold: 4 };
const NAB = { name: 'NAB', fee_upto: 19, fee_above: 29, packet_threshold: 4 };

describe('Block Delivery — packet count (server-computed)', () => {
  it('sums cart item quantities, not distinct products', () => {
    // Product A × 2, Product B × 3  → 5 packets
    expect(calculatePacketCount([{ quantity: 2 }, { quantity: 3 }])).toBe(5);
  });

  it('handles single item and empty/invalid carts', () => {
    expect(calculatePacketCount([{ quantity: 1 }])).toBe(1);
    expect(calculatePacketCount([])).toBe(0);
    expect(calculatePacketCount(null)).toBe(0);
    expect(calculatePacketCount(undefined)).toBe(0);
  });

  it('reuses a product-specific packet field when present', () => {
    expect(calculatePacketCount([{ quantity: 1, packets: 3 }, { quantity: 2 }])).toBe(5);
  });
});

describe('Block Delivery — fee tiers (acceptance criteria)', () => {
  it('V-Block: 1 packet → ₹9', () => expect(calculateBlockDeliveryCharge(V_BLOCK, 1)).toBe(9));
  it('V-Block: 4 packets → ₹9', () => expect(calculateBlockDeliveryCharge(V_BLOCK, 4)).toBe(9));
  it('V-Block: 5 packets → ₹19', () => expect(calculateBlockDeliveryCharge(V_BLOCK, 5)).toBe(19));
  it('SR-Block: 3 packets → ₹9', () => expect(calculateBlockDeliveryCharge(SR_BLOCK, 3)).toBe(9));
  it('SR-Block: 4 packets → ₹9', () => expect(calculateBlockDeliveryCharge(SR_BLOCK, 4)).toBe(9));
  it('X-Lab: 5 packets → ₹19', () => expect(calculateBlockDeliveryCharge(X_LAB, 5)).toBe(19));
  it('X-Lab: 6 packets → ₹19', () => expect(calculateBlockDeliveryCharge(X_LAB, 6)).toBe(19));
  it('CV Raman: 4 packets → ₹19', () => expect(calculateBlockDeliveryCharge(CV_RAMAN, 4)).toBe(19));
  it('CV Raman: 5 packets → ₹29', () => expect(calculateBlockDeliveryCharge(CV_RAMAN, 5)).toBe(29));
  it('NAB: 2 packets → ₹19', () => expect(calculateBlockDeliveryCharge(NAB, 2)).toBe(19));
  it('NAB: 4 packets → ₹19', () => expect(calculateBlockDeliveryCharge(NAB, 4)).toBe(19));
  it('NAB: 6 packets → ₹29', () => expect(calculateBlockDeliveryCharge(NAB, 6)).toBe(29));
  it('NAB: 7 packets → ₹29', () => expect(calculateBlockDeliveryCharge(NAB, 7)).toBe(29));

  it('null block → ₹0 (defensive)', () => expect(calculateBlockDeliveryCharge(null, 3)).toBe(0));

  it('respects a future custom threshold', () => {
    const custom = { fee_upto: 5, fee_above: 10, packet_threshold: 2 };
    expect(calculateBlockDeliveryCharge(custom, 2)).toBe(5);
    expect(calculateBlockDeliveryCharge(custom, 3)).toBe(10);
  });
});

describe('Menu price adjustment — effective price (reversible, non-compounding)', () => {
  it('₹100 decreased by ₹10 → ₹90', () => {
    expect(computeEffectivePrice(100, { adjustmentType: 'decrease_fixed', amount: 10 })).toBe(90);
  });

  it('₹100 increased by ₹10 → ₹110', () => {
    expect(computeEffectivePrice(100, { adjustmentType: 'increase_fixed', amount: 10 })).toBe(110);
  });

  it('₹100 increased by 10% → ₹110', () => {
    expect(computeEffectivePrice(100, { adjustmentType: 'increase_percent', amount: 10 })).toBe(110);
  });

  it('₹100 decreased by 10% → ₹90', () => {
    expect(computeEffectivePrice(100, { adjustmentType: 'decrease_percent', amount: 10 })).toBe(90);
  });

  it('null adjustment → base price unchanged', () => {
    expect(computeEffectivePrice(149, null)).toBe(149);
  });

  it('never produces a negative price (clamped to ₹0)', () => {
    expect(computeEffectivePrice(5, { adjustmentType: 'decrease_fixed', amount: 10 })).toBe(0);
    expect(computeEffectivePrice(100, { adjustmentType: 'decrease_percent', amount: 200 })).toBe(0);
  });

  it('is NON-compounding: always computed from the base, so re-applying is idempotent', () => {
    const base = 100;
    const adj = { adjustmentType: 'decrease_fixed', amount: 10 };
    const once = computeEffectivePrice(base, adj);
    const twice = computeEffectivePrice(base, adj); // same base → same result, never ₹80
    expect(once).toBe(90);
    expect(twice).toBe(90);
  });

  it('rounds to the nearest paisa without drift', () => {
    expect(computeEffectivePrice(99.99, { adjustmentType: 'decrease_percent', amount: 10 })).toBe(89.99);
    expect(computeEffectivePrice(33.33, { adjustmentType: 'increase_percent', amount: 10 })).toBe(36.66);
  });
});

describe('GST (config-driven, default off)', () => {
  it('returns ₹0 when disabled', () => {
    expect(calculateGst(200, { enabled: false, percent: 0.05 })).toBe(0);
    expect(calculateGst(200, {})).toBe(0);
  });

  it('computes a percentage when enabled', () => {
    expect(calculateGst(200, { enabled: true, percent: 0.05 })).toBe(10);
    expect(calculateGst(100, { enabled: true, percent: 0.18 })).toBe(18);
  });

  it('is paise-accurate', () => {
    expect(calculateGst(149, { enabled: true, percent: 0.05 })).toBe(7.45);
  });
});

describe('Handling charge (config-driven, default off)', () => {
  it('returns ₹0 when disabled', () => {
    expect(calculateHandlingCharge({ enabled: false, amount: 5 })).toBe(0);
    expect(calculateHandlingCharge({})).toBe(0);
  });

  it('returns the flat amount when enabled', () => {
    expect(calculateHandlingCharge({ enabled: true, amount: 5 })).toBe(5);
    expect(calculateHandlingCharge({ enabled: true, amount: 10 })).toBe(10);
  });

  it('never negative', () => {
    expect(calculateHandlingCharge({ enabled: true, amount: -5 })).toBe(0);
  });
});

describe('Config-aware prepaid / COD charges keep existing defaults', () => {
  it('prepaid defaults to 3% + ₹9 when no override is passed', () => {
    const r = calculatePrepaidCharge(100);
    expect(r.percentAmount).toBe(3);
    expect(r.platformFee).toBe(9);
    expect(r.total).toBe(12);
  });

  it('prepaid honours a config override (percent + fee)', () => {
    const r = calculatePrepaidCharge(100, { percent: 0.05, platformFee: 5 });
    expect(r.percentAmount).toBe(5);
    expect(r.platformFee).toBe(5);
  });

  it('prepaid can disable the platform fee', () => {
    const r = calculatePrepaidCharge(100, { platformFeeEnabled: false });
    expect(r.platformFee).toBe(0);
    expect(r.total).toBe(3);
  });

  it('prepaid waiveGst zeroes both components', () => {
    const r = calculatePrepaidCharge(100, { waiveGst: true });
    expect(r.total).toBe(0);
  });

  it('COD advance keeps the ₹500 flat/percent tiers by default', () => {
    expect(calculateFoodsCodAdvance(400)).toBe(9);   // <= ₹500 → flat ₹9
    expect(calculateFoodsCodAdvance(1000)).toBe(40);  // > ₹500 → 4%
  });
});
