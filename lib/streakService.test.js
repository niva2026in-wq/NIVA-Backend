import { describe, it, expect } from 'vitest';
import { istDateKey, computeProgress, rewardLabel } from './streakService.js';

// ── Chainable Supabase mock: resolves the orders query to a fixed row set ──────
function mockSupabase(rows) {
  const builder = {
    _rows: rows,
    select() { return this; },
    eq() { return this; },
    not() { return this; },
    gte() { return this; },
    lte() { return this; },
    then(resolve) { return resolve({ data: this._rows, error: null }); },
  };
  return { from() { return builder; } };
}

const campaign = {
  id: 'camp1',
  required_days: 5,
  start_date: '2026-11-01T00:00:00+05:30',
  end_date: '2026-11-08T00:00:00+05:30',
};

describe('istDateKey', () => {
  it('maps a UTC timestamp to its IST calendar date', () => {
    // 2026-11-07 20:00 UTC = 2026-11-08 01:30 IST → counts as Nov 8 (IST).
    expect(istDateKey('2026-11-07T20:00:00Z')).toBe('2026-11-08');
  });
  it('keeps same-day IST times on the same date', () => {
    expect(istDateKey('2026-11-07T10:00:00Z')).toBe('2026-11-07'); // 15:30 IST
  });
  it('returns null for falsy input', () => {
    expect(istDateKey(null)).toBe(null);
  });
});

describe('computeProgress — distinct IST ordering days', () => {
  it('counts multiple orders on the same IST date as ONE day', async () => {
    const rows = [
      { id: 'o1', order_date: '2026-11-03T06:00:00Z', status: 'delivered' },
      { id: 'o2', order_date: '2026-11-03T12:00:00Z', status: 'delivered' },
      { id: 'o3', order_date: '2026-11-03T15:00:00Z', status: 'delivered' },
    ];
    const r = await computeProgress(mockSupabase(rows), campaign, 'cust1');
    expect(r.completedDays).toBe(1);
    expect(r.qualifyingDates).toEqual(['2026-11-03']);
    expect(r.completed).toBe(false);
  });

  it('counts NON-consecutive days correctly and completes at the required count', async () => {
    // Days 1, 3, 5, 6, 7 (non-consecutive) → 5 distinct days → completes (Y=5).
    const rows = [
      { id: 'o1', order_date: '2026-11-01T06:00:00Z', status: 'delivered' },
      { id: 'o2', order_date: '2026-11-03T06:00:00Z', status: 'delivered' },
      { id: 'o3', order_date: '2026-11-05T06:00:00Z', status: 'delivered' },
      { id: 'o4', order_date: '2026-11-06T06:00:00Z', status: 'delivered' },
      { id: 'o5', order_date: '2026-11-07T06:00:00Z', status: 'delivered' },
    ];
    const r = await computeProgress(mockSupabase(rows), campaign, 'cust1');
    expect(r.completedDays).toBe(5);
    expect(r.completed).toBe(true);
  });

  it('is in-progress below the required day count', async () => {
    const rows = [
      { id: 'o1', order_date: '2026-11-01T06:00:00Z', status: 'delivered' },
      { id: 'o2', order_date: '2026-11-03T06:00:00Z', status: 'delivered' },
      { id: 'o3', order_date: '2026-11-05T06:00:00Z', status: 'delivered' },
    ];
    const r = await computeProgress(mockSupabase(rows), campaign, 'cust1');
    expect(r.completedDays).toBe(3);
    expect(r.completed).toBe(false);
  });

  it('falls back to created_at when order_date is missing', async () => {
    const rows = [
      { id: 'o1', order_date: null, created_at: '2026-11-02T06:00:00Z', status: 'delivered' },
    ];
    const r = await computeProgress(mockSupabase(rows), campaign, 'cust1');
    expect(r.qualifyingDates).toEqual(['2026-11-02']);
  });

  it('returns empty progress with no customer id', async () => {
    const r = await computeProgress(mockSupabase([]), campaign, null);
    expect(r.completedDays).toBe(0);
    expect(r.completed).toBe(false);
  });
});

describe('rewardLabel', () => {
  it('formats a percentage reward with a max-discount cap', () => {
    expect(rewardLabel({ discountType: 'percentage', discountValue: 20, maxDiscount: 50 })).toBe('20% OFF up to ₹50');
  });
  it('formats a percentage reward without a cap', () => {
    expect(rewardLabel({ discountType: 'percentage', discountValue: 15, maxDiscount: null })).toBe('15% OFF');
  });
  it('formats a flat reward', () => {
    expect(rewardLabel({ discountType: 'flat', discountValue: 75 })).toBe('₹75 OFF');
  });
});
