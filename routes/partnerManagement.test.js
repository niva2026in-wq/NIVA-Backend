import { describe, it, expect, vi } from 'vitest';

/**
 * Regression tests for partner earnings / completed-order settlement logic
 * (routes/partnerManagement.js).
 *
 * These lock down the root-cause fixes for:
 *   - Bug 4: completed-order count showing zero
 *   - Bug 5: earnings tab showing zero
 *   - Bug 6: real-time revenue glitches / double counting
 *
 * We test the REAL pure helpers the route uses (exposed via router._test):
 *   calculatePartnerEarning, resolvePartnerEarning, buildSettlements.
 *
 * The frontend derives:
 *   totalDeliveries = sum(day.totalOrders)   → the "completed order count"
 *   totalEarnings   = sum(order.partnerEarning)
 * so these tests also assert those aggregates to protect the UI contract.
 */

// The route module imports supabase/auth/email at load time. getSupabase is
// lazy (only called inside handlers), but we mock these so importing the module
// never needs real env/credentials and never performs I/O.
vi.mock('../lib/supabase', () => ({ getSupabase: () => ({}) }));
vi.mock('../middleware/auth', () => ({
  authenticateToken: (req, _res, next) => next(),
  requireRole: () => (req, _res, next) => next(),
}));
vi.mock('../lib/emailService', () => ({ sendStatusUpdateEmail: vi.fn().mockResolvedValue(undefined) }));

const router = (await import('./partnerManagement.js')).default;
const { calculatePartnerEarning, resolvePartnerEarning, buildSettlements } = router._test;

// Helper to build a delivered order row as returned by the settlement query.
function deliveredOrder(overrides = {}) {
  return {
    id: 'o1',
    order_number: 'MR101',
    items: [{ name: 'Veg Meal', quantity: 1, price: 120 }],
    total_amount: 135,
    status: 'delivered',
    payment_method: 'cod',
    delivery_date: '2026-10-15',
    order_date: '2026-10-15T12:00:00.000Z',
    delivery_type: 'room',
    room_delivery_charge: 15,
    partner_amount: null,
    food_amount: 120,
    number_of_packets: 1,
    customer_name: 'Asha',
    customer_phone: '9000000001',
    hostel_name: 'Krishna',
    room_number: '101',
    hostel_type: 'girls',
    restaurant_id: 'r1',
    vendor_name: 'Spice Hub',
    created_at: '2026-10-15T12:30:00.000Z',
    delivered_at: '2026-10-15T13:00:00.000Z',
    ...overrides,
  };
}

describe('calculatePartnerEarning — packet tiers', () => {
  const cases = [
    [0, 15], [1, 15], [2, 15],
    [3, 30], [4, 30],
    [5, 35], [6, 35],
    [7, 40], [8, 40],
    [9, 45], [20, 45],
  ];
  cases.forEach(([pkts, expected]) => {
    it(`${pkts} packet(s) → ₹${expected}`, () => {
      expect(calculatePartnerEarning(pkts)).toBe(expected);
    });
  });
});

describe('resolvePartnerEarning — stored vs tier fallback', () => {
  it('uses a valid stored partner_amount', () => {
    expect(resolvePartnerEarning(25, 1)).toBe(25);
    expect(resolvePartnerEarning('30.5', 1)).toBe(30.5);
  });
  it('treats the legacy default ₹20 as unset → falls back to tier', () => {
    expect(resolvePartnerEarning(20, 1)).toBe(15); // 1 pkt tier
    expect(resolvePartnerEarning(20, 3)).toBe(30); // 3 pkt tier
  });
  it('treats 0 / null / NaN as unset → falls back to tier', () => {
    expect(resolvePartnerEarning(0, 5)).toBe(35);
    expect(resolvePartnerEarning(null, 5)).toBe(35);
    expect(resolvePartnerEarning(undefined, 7)).toBe(40);
    expect(resolvePartnerEarning('not-a-number', 1)).toBe(15);
  });
});

describe('buildSettlements — grouping, totals, counting', () => {
  it('returns an empty array for no orders (confirmed-zero case)', () => {
    expect(buildSettlements([])).toEqual([]);
    expect(buildSettlements(null)).toEqual([]);
    expect(buildSettlements(undefined)).toEqual([]);
  });

  it('counts each delivered order exactly once (no double counting)', () => {
    const orders = [
      deliveredOrder({ id: 'a', number_of_packets: 1 }),
      deliveredOrder({ id: 'b', number_of_packets: 1 }),
      deliveredOrder({ id: 'c', number_of_packets: 1 }),
    ];
    const settlements = buildSettlements(orders);
    const totalDeliveries = settlements.reduce((n, d) => n + d.totalOrders, 0);
    const uniqueIds = new Set(settlements.flatMap(d => d.orders.map(o => o.id)));

    expect(totalDeliveries).toBe(3);           // completed-order count (Bug 4)
    expect(uniqueIds.size).toBe(3);            // no duplicates
    // 3 single-packet orders → ₹15 each → ₹45 total earnings (Bug 5)
    const totalEarnings = settlements
      .flatMap(d => d.orders)
      .reduce((s, o) => s + o.partnerEarning, 0);
    expect(totalEarnings).toBe(45);
  });

  it('groups by date and sorts newest-first with correct per-day totals', () => {
    const orders = [
      deliveredOrder({ id: 'a', delivery_date: '2026-10-14', number_of_packets: 3 }), // ₹30
      deliveredOrder({ id: 'b', delivery_date: '2026-10-15', number_of_packets: 1 }), // ₹15
      deliveredOrder({ id: 'c', delivery_date: '2026-10-15', number_of_packets: 5 }), // ₹35
    ];
    const settlements = buildSettlements(orders);

    expect(settlements.map(d => d.date)).toEqual(['2026-10-15', '2026-10-14']);
    const day15 = settlements.find(d => d.date === '2026-10-15');
    const day14 = settlements.find(d => d.date === '2026-10-14');
    expect(day15.totalOrders).toBe(2);
    expect(day15.deliveryTotal).toBe(50); // 15 + 35
    expect(day14.totalOrders).toBe(1);
    expect(day14.deliveryTotal).toBe(30);
  });

  it('prefers a real stored partner_amount over the tier calc', () => {
    const orders = [deliveredOrder({ id: 'a', partner_amount: 42, number_of_packets: 1 })];
    const [day] = buildSettlements(orders);
    expect(day.orders[0].partnerEarning).toBe(42);
    expect(day.deliveryTotal).toBe(42);
  });

  it('parses a JSON-string items field and derives packets when not set', () => {
    const orders = [deliveredOrder({
      id: 'a',
      number_of_packets: null,
      items: JSON.stringify([
        { name: 'A', quantity: 2, price: 50 },
        { name: 'B', quantity: 2, price: 50 },
      ]),
    })];
    const [day] = buildSettlements(orders);
    // 4 total quantity → 3-4 tier → ₹30
    expect(day.orders[0].partnerEarning).toBe(30);
    expect(day.orders[0].items).toHaveLength(2);
  });
});
