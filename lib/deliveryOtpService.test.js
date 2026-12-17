/**
 * Unit tests for the Delivery OTP service (Room & Block delivery confirmation).
 *
 * Uses a small in-memory fake of the Supabase query builder covering exactly
 * the call shapes the service uses (select/eq/is/in/not/maybeSingle/single,
 * update, upsert). No network, no real DB.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import * as svc from './deliveryOtpService.js';

// ─── Minimal in-memory Supabase fake ─────────────────────────────────────────

function makeDb(initial = {}) {
  const tables = {
    delivery_otps: [...(initial.delivery_otps || [])],
    orders: [...(initial.orders || [])],
  };

  function rowMatches(row, filters) {
    for (const f of filters) {
      if (f.type === 'eq' && row[f.col] !== f.val) return false;
      if (f.type === 'is') {
        const isNull = row[f.col] === null || row[f.col] === undefined;
        if (f.val === null && !isNull) return false;
      }
      if (f.type === 'in' && !f.val.includes(row[f.col])) return false;
      if (f.type === 'notin' && f.val.includes(row[f.col])) return false;
    }
    return true;
  }

  class Builder {
    constructor(table) {
      this.table = table;
      this.op = null;
      this.payload = null;
      this.opts = null;
      this.filters = [];
      this._select = false;
    }
    select() { if (!this.op) this.op = 'select'; this._select = true; return this; }
    update(payload) { this.op = 'update'; this.payload = payload; return this; }
    upsert(payload, opts) { this.op = 'upsert'; this.payload = payload; this.opts = opts || {}; return this; }
    eq(col, val) { this.filters.push({ type: 'eq', col, val }); return this; }
    is(col, val) { this.filters.push({ type: 'is', col, val }); return this; }
    in(col, val) { this.filters.push({ type: 'in', col, val }); return this; }
    not(col, operator, val) {
      if (operator === 'in') {
        const arr = String(val).replace(/[()]/g, '').split(',').map((s) => s.trim());
        this.filters.push({ type: 'notin', col, val: arr });
      }
      return this;
    }
    limit(n) { this._limit = n; return this; }
    order(col, opts) { this._order = { col, ascending: opts ? opts.ascending !== false : true }; return this; }
    _run() {
      const rows = tables[this.table];
      if (this.op === 'select') {
        let matched = rows.filter((r) => rowMatches(r, this.filters));
        if (this._order) {
          const { col, ascending } = this._order;
          matched = matched.slice().sort((a, b) => {
            const av = a[col], bv = b[col];
            if (av === bv) return 0;
            if (av == null) return 1;
            if (bv == null) return -1;
            return (av < bv ? -1 : 1) * (ascending ? 1 : -1);
          });
        }
        if (typeof this._limit === 'number') matched = matched.slice(0, this._limit);
        return { data: matched.map((r) => ({ ...r })), error: null };
      }
      if (this.op === 'update') {
        const matched = rows.filter((r) => rowMatches(r, this.filters));
        matched.forEach((r) => Object.assign(r, this.payload));
        return { data: matched.map((r) => ({ ...r })), error: null };
      }
      if (this.op === 'upsert') {
        const onConflict = this.opts.onConflict;
        const ignoreDuplicates = !!this.opts.ignoreDuplicates;
        const results = [];
        for (const r of this.payload) {
          const idx = rows.findIndex((x) => x[onConflict] === r[onConflict]);
          if (idx >= 0) {
            if (!ignoreDuplicates) { Object.assign(rows[idx], r); results.push({ ...rows[idx] }); }
          } else {
            rows.push({ ...r });
            results.push({ ...rows[rows.length - 1] });
          }
        }
        return { data: results, error: null };
      }
      return { data: null, error: null };
    }
    maybeSingle() { const { data, error } = this._run(); return Promise.resolve({ data: data && data.length ? data[0] : null, error }); }
    single() {
      const { data, error } = this._run();
      if (!data || data.length === 0) return Promise.resolve({ data: null, error: { code: 'PGRST116' } });
      return Promise.resolve({ data: data[0], error });
    }
    then(resolve, reject) {
      try { resolve(this._run()); } catch (e) { reject(e); }
    }
  }

  return {
    _tables: tables,
    from(table) { return new Builder(table); },
  };
}

function seedOtp(code, overrides = {}) {
  const salt = 'fixedsalt';
  return {
    order_id: overrides.order_id || 'o1',
    otp_code: code,
    otp_hash: svc.hashOtp(code, salt),
    otp_salt: salt,
    delivery_type: overrides.delivery_type || 'room',
    attempts: 0,
    last_attempt_at: null,
    locked_until: null,
    verified_at: null,
    verified_by_partner_id: null,
    ...overrides,
  };
}

const PARTNER = { id: 'p1', name: 'Test Partner' };

function roomOrder(extra = {}) {
  return {
    id: 'o1', status: 'taken', delivery_type: 'room',
    assigned_partner_id: 'p1', restaurant_id: 'r1', customer_id: 'c1',
    ...extra,
  };
}

// ─── Pure helpers ─────────────────────────────────────────────────────────────

describe('OTP generation', () => {
  it('always produces exactly four numeric digits', () => {
    for (let i = 0; i < 2000; i++) {
      const code = svc.generateOtpCode();
      expect(code).toMatch(/^\d{4}$/);
    }
  });

  it('preserves leading zeros across a large sample', () => {
    let sawLeadingZero = false;
    for (let i = 0; i < 5000; i++) {
      const code = svc.generateOtpCode();
      if (code[0] === '0') { sawLeadingZero = true; expect(code.length).toBe(4); }
    }
    expect(sawLeadingZero).toBe(true);
  });

  it('hash verifies the same code and rejects a different one (incl. leading-zero codes)', () => {
    const salt = 'abc123';
    expect(svc.hashOtp('0007', salt)).toBe(svc.hashOtp('0007', salt));
    expect(svc.hashOtp('0007', salt)).not.toBe(svc.hashOtp('7', salt));
    expect(svc.hashOtp('0007', salt)).not.toBe(svc.hashOtp('0008', salt));
  });
});

describe('eligibility', () => {
  it('normal, room and block are all OTP-generation-eligible', () => {
    // Widened so Normal Delivery orders ALSO get a customer-facing OTP that
    // the restaurant can verify directly to 'delivered'. The PARTNER's own
    // delivery-completion action remains Room & Block only — see the
    // dedicated PARTNER_OTP_DELIVERY_TYPES tests below.
    expect(svc.isOtpEligible({ delivery_type: 'room' })).toBe(true);
    expect(svc.isOtpEligible({ delivery_type: 'block' })).toBe(true);
    expect(svc.isOtpEligible({ delivery_type: 'normal' })).toBe(true);
    expect(svc.isOtpEligible({ delivery_type: undefined })).toBe(false);
    expect(svc.isOtpEligible({ delivery_type: 'unknown_type' })).toBe(false);
  });

  it('the partner delivery-completion action stays scoped to Room & Block only', () => {
    expect(svc.PARTNER_OTP_DELIVERY_TYPES).toEqual(['room', 'block']);
  });

  it('terminal statuses are not active', () => {
    expect(svc.isActiveStatus('delivered')).toBe(false);
    expect(svc.isActiveStatus('cancelled')).toBe(false);
    expect(svc.isActiveStatus('rejected')).toBe(false);
    expect(svc.isActiveStatus('taken')).toBe(true);
    expect(svc.isActiveStatus('out_for_delivery')).toBe(true);
  });
});

describe('isValidOtpFormat', () => {
  it('accepts exactly four digits including leading zeros', () => {
    expect(svc.isValidOtpFormat('0427')).toBe(true);
    expect(svc.isValidOtpFormat('0000')).toBe(true);
    expect(svc.isValidOtpFormat('9999')).toBe(true);
    expect(svc.isValidOtpFormat(427)).toBe(false);     // 3 chars after String()
    expect(svc.isValidOtpFormat(1234)).toBe(true);      // numeric 4-digit ok
    expect(svc.isValidOtpFormat(' 0427 ')).toBe(true);  // trimmed
  });
  it('rejects wrong length / non-numeric / empty', () => {
    expect(svc.isValidOtpFormat('')).toBe(false);
    expect(svc.isValidOtpFormat('12')).toBe(false);
    expect(svc.isValidOtpFormat('12345')).toBe(false);
    expect(svc.isValidOtpFormat('12a4')).toBe(false);
    expect(svc.isValidOtpFormat('    ')).toBe(false);
    expect(svc.isValidOtpFormat(null)).toBe(false);
    expect(svc.isValidOtpFormat(undefined)).toBe(false);
  });
});

describe('ensureDeliveryOtp', () => {
  it('generates once and is idempotent', async () => {
    const db = makeDb({ orders: [roomOrder()] });
    const c1 = await svc.ensureDeliveryOtp(db, roomOrder());
    expect(c1).toMatch(/^\d{4}$/);
    const c2 = await svc.ensureDeliveryOtp(db, roomOrder());
    expect(c2).toBe(c1);
    expect(db._tables.delivery_otps.length).toBe(1);
  });

  it('generates a code for Normal Delivery orders too (restaurant OTP flow)', async () => {
    const db = makeDb();
    const code = await svc.ensureDeliveryOtp(db, { id: 'n1', restaurant_id: 'r1', delivery_type: 'normal' });
    expect(code).toMatch(/^\d{4}$/);
    expect(db._tables.delivery_otps.length).toBe(1);
  });

  it('returns null for a truly ineligible/unknown delivery type', async () => {
    const db = makeDb();
    const code = await svc.ensureDeliveryOtp(db, { id: 'n1', delivery_type: 'carrier_pigeon' });
    expect(code).toBeNull();
    expect(db._tables.delivery_otps.length).toBe(0);
  });

  it('avoids handing out a code that collides with another active order at the same restaurant', async () => {
    // Order o1 already holds code '0427' at restaurant r1 and is still active.
    const db = makeDb({
      orders: [roomOrder({ id: 'o1', restaurant_id: 'r1', status: 'taken' })],
      delivery_otps: [seedOtp('0427', { order_id: 'o1' })],
    });
    const newOrder = { id: 'o2', restaurant_id: 'r1', delivery_type: 'room' };

    // Force the RNG to propose the colliding code twice, then a fresh one —
    // deterministically proving the retry loop detects and avoids the clash.
    const spy = vi.spyOn(crypto, 'randomInt')
      .mockReturnValueOnce(427)
      .mockReturnValueOnce(427)
      .mockReturnValueOnce(999);

    const code = await svc.ensureDeliveryOtp(db, newOrder);
    expect(code).toBe('0999');
    expect(code).not.toBe('0427');
    spy.mockRestore();
  });

  it('does not attempt collision avoidance when the order has no restaurant_id (best-effort, non-fatal)', async () => {
    const db = makeDb({
      orders: [roomOrder({ id: 'o1', restaurant_id: 'r1' })],
      delivery_otps: [seedOtp('0427', { order_id: 'o1' })],
    });
    // No restaurant_id on the new order — collision check is skipped, not fatal.
    const code = await svc.ensureDeliveryOtp(db, { id: 'o2', delivery_type: 'room' });
    expect(code).toMatch(/^\d{4}$/);
  });
});

// ─── verifyAndDeliver ─────────────────────────────────────────────────────────

describe('verifyAndDeliver', () => {
  let db;
  beforeEach(() => {
    db = makeDb({
      orders: [roomOrder()],
      delivery_otps: [seedOtp('0427')],
    });
  });

  it('rejects a partner the order is not assigned to', async () => {
    const res = await svc.verifyAndDeliver(db, {
      order: roomOrder({ assigned_partner_id: 'someone_else' }),
      partner: PARTNER,
      submittedOtp: '0427',
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('WRONG_PARTNER');
    expect(res.status).toBe(403);
  });

  it('rejects ineligible (Normal) delivery', async () => {
    const res = await svc.verifyAndDeliver(db, {
      order: roomOrder({ delivery_type: 'normal' }),
      partner: PARTNER,
      submittedOtp: '0427',
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NOT_ELIGIBLE');
  });

  it('rejects an incorrect OTP without delivering, and counts the attempt', async () => {
    const res = await svc.verifyAndDeliver(db, { order: roomOrder(), partner: PARTNER, submittedOtp: '1111' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('INCORRECT_OTP');
    expect(db._tables.orders[0].status).toBe('taken'); // unchanged
    expect(db._tables.delivery_otps[0].attempts).toBe(1);
    expect(db._tables.delivery_otps[0].verified_at).toBeFalsy();
  });

  it('delivers directly from an accepted state with the correct OTP (no QR needed)', async () => {
    const res = await svc.verifyAndDeliver(db, { order: roomOrder({ status: 'taken' }), partner: PARTNER, submittedOtp: '0427' });
    expect(res.ok).toBe(true);
    expect(res.delivered).toBe(true);
    expect(res.firedSideEffects).toBe(true);
    expect(db._tables.orders[0].status).toBe('delivered');
    expect(db._tables.orders[0].delivered_at).toBeTruthy();
    expect(db._tables.delivery_otps[0].verified_at).toBeTruthy();
  });

  it('also works from out_for_delivery (QR workflow final step)', async () => {
    db._tables.orders[0].status = 'out_for_delivery';
    const res = await svc.verifyAndDeliver(db, { order: roomOrder({ status: 'out_for_delivery' }), partner: PARTNER, submittedOtp: '0427' });
    expect(res.ok).toBe(true);
    expect(res.firedSideEffects).toBe(true);
    expect(db._tables.orders[0].status).toBe('delivered');
  });

  it('is exactly-once: a duplicate/concurrent correct submit does not re-fire side effects', async () => {
    const stale = roomOrder({ status: 'taken' }); // both callers saw it active
    const first = await svc.verifyAndDeliver(db, { order: stale, partner: PARTNER, submittedOtp: '0427' });
    const second = await svc.verifyAndDeliver(db, { order: { ...stale }, partner: PARTNER, submittedOtp: '0427' });
    expect(first.firedSideEffects).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.delivered).toBe(true);
    expect(second.firedSideEffects).toBe(false); // ← no double processing
    expect(db._tables.orders[0].status).toBe('delivered');
  });

  it('treats an already-delivered order as idempotent success (no re-fire)', async () => {
    const res = await svc.verifyAndDeliver(db, { order: roomOrder({ status: 'delivered' }), partner: PARTNER, submittedOtp: '0427' });
    expect(res.ok).toBe(true);
    expect(res.firedSideEffects).toBe(false);
  });

  it('cannot deliver a cancelled order', async () => {
    const res = await svc.verifyAndDeliver(db, { order: roomOrder({ status: 'cancelled' }), partner: PARTNER, submittedOtp: '0427' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('ALREADY_TERMINAL');
  });

  it('applies a temporary lock after repeated wrong attempts (brute-force protection)', async () => {
    for (let i = 0; i < svc.MAX_ATTEMPTS; i++) {
      const r = await svc.verifyAndDeliver(db, { order: roomOrder(), partner: PARTNER, submittedOtp: '9999' });
      expect(r.code).toBe('INCORRECT_OTP');
    }
    const locked = await svc.verifyAndDeliver(db, { order: roomOrder(), partner: PARTNER, submittedOtp: '9999' });
    expect(locked.ok).toBe(false);
    expect(locked.code).toBe('LOCKED');
    expect(locked.status).toBe(423);
    expect(locked.retryAfter).toBeGreaterThan(0);
    // Even the CORRECT code is held off while locked (not permanently though).
    const stillLocked = await svc.verifyAndDeliver(db, { order: roomOrder(), partner: PARTNER, submittedOtp: '0427' });
    expect(stillLocked.code).toBe('LOCKED');
    expect(db._tables.orders[0].status).toBe('taken'); // never delivered during lock
  });

  it('works for Block delivery too', async () => {
    const bdb = makeDb({
      orders: [roomOrder({ id: 'b1', delivery_type: 'block', restaurant_id: 'r1', status: 'prepared' })],
      delivery_otps: [seedOtp('0088', { order_id: 'b1', delivery_type: 'block' })],
    });
    const res = await svc.verifyAndDeliver(bdb, {
      order: roomOrder({ id: 'b1', delivery_type: 'block', status: 'prepared' }),
      partner: PARTNER,
      submittedOtp: '0088',
    });
    expect(res.ok).toBe(true);
    expect(res.firedSideEffects).toBe(true);
    expect(bdb._tables.orders[0].status).toBe('delivered');
  });
});

// ─── verifyAndDeliverAutoForRestaurant (no manual order selection) ────────────
//
// The restaurant owner supplies ONLY the 4-digit code; the function itself
// must locate the correct order, scoped to the authenticated restaurant's
// active orders, and apply the delivery-type-specific transition.

describe('verifyAndDeliverAutoForRestaurant', () => {
  it('returns NOT_FOUND when no active order at this restaurant holds the code', async () => {
    const db = makeDb({
      orders: [roomOrder({ restaurant_id: 'r1' })],
      delivery_otps: [seedOtp('0427')],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '9999' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NOT_FOUND');
    expect(res.status).toBe(404);
    expect(res.message).toMatch(/No active order found/i);
  });

  it('never matches another restaurant\u2019s order, even with the correct code', async () => {
    const db = makeDb({
      orders: [roomOrder({ restaurant_id: 'r1' })],
      delivery_otps: [seedOtp('0427')],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r2', submittedOtp: '0427' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NOT_FOUND');
    expect(db._tables.orders[0].status).toBe('taken'); // untouched
  });

  it('Normal Delivery: correct OTP transitions directly to delivered, with delivered_at set', async () => {
    const db = makeDb({
      orders: [{ id: 'n1', restaurant_id: 'r1', delivery_type: 'normal', status: 'out_for_delivery', customer_id: 'c1' }],
      delivery_otps: [seedOtp('1234', { order_id: 'n1', delivery_type: 'normal' })],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '1234' });
    expect(res.ok).toBe(true);
    expect(res.targetStatus).toBe('delivered');
    expect(res.deliveryType).toBe('normal');
    expect(res.firedSideEffects).toBe(true);
    expect(db._tables.orders[0].status).toBe('delivered');
    expect(db._tables.orders[0].delivered_at).toBeTruthy();
    expect(db._tables.delivery_otps[0].verified_at).toBeTruthy();
  });

  it('Room Delivery: correct OTP transitions to out_for_delivery, NOT delivered, and does not set delivered_at', async () => {
    const db = makeDb({
      orders: [roomOrder({ restaurant_id: 'r1', status: 'taken' })],
      delivery_otps: [seedOtp('0427')],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '0427' });
    expect(res.ok).toBe(true);
    expect(res.targetStatus).toBe('out_for_delivery');
    expect(res.deliveryType).toBe('room');
    expect(db._tables.orders[0].status).toBe('out_for_delivery');
    expect(db._tables.orders[0].delivered_at).toBeFalsy();
    expect(db._tables.orders[0].out_for_delivery_at).toBeTruthy();
  });

  it('Block Delivery: correct OTP transitions to out_for_delivery, NOT delivered', async () => {
    const db = makeDb({
      orders: [roomOrder({ id: 'b1', restaurant_id: 'r1', delivery_type: 'block', status: 'prepared' })],
      delivery_otps: [seedOtp('0088', { order_id: 'b1', delivery_type: 'block' })],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '0088' });
    expect(res.ok).toBe(true);
    expect(res.targetStatus).toBe('out_for_delivery');
    expect(res.deliveryType).toBe('block');
    expect(db._tables.orders[0].status).toBe('out_for_delivery');
    expect(db._tables.orders[0].delivered_at).toBeFalsy();
  });

  it('is exactly-once on a duplicate submit of the same correct code (no double side effects)', async () => {
    const db = makeDb({
      orders: [roomOrder({ restaurant_id: 'r1', status: 'taken' })],
      delivery_otps: [seedOtp('0427')],
    });
    const first = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '0427' });
    const second = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '0427' });
    expect(first.firedSideEffects).toBe(true);
    // Second submit: the OTP's verified_at is already set, so there's no
    // active, unused-OTP order left to match — this is the expected,
    // safe "nothing left to verify" outcome of the exactly-once design.
    expect(second.ok).toBe(false);
    expect(second.code).toBe('NOT_FOUND');
    expect(db._tables.orders[0].status).toBe('out_for_delivery'); // unchanged by the 2nd call
  });

  it('cannot match an already-delivered or cancelled order', async () => {
    const db = makeDb({
      orders: [roomOrder({ restaurant_id: 'r1', status: 'delivered' })],
      delivery_otps: [seedOtp('0427')],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '0427' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NOT_FOUND');
  });

  it('refuses to guess when multiple active orders at the same restaurant share a code (collision safety net)', async () => {
    const db = makeDb({
      orders: [
        roomOrder({ id: 'o1', restaurant_id: 'r1', status: 'taken' }),
        roomOrder({ id: 'o2', restaurant_id: 'r1', status: 'taken' }),
      ],
      delivery_otps: [seedOtp('0427', { order_id: 'o1' }), seedOtp('0427', { order_id: 'o2' })],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '0427' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('MULTIPLE_MATCHES');
    expect(res.status).toBe(409);
    // Neither order was touched — no arbitrary selection.
    expect(db._tables.orders[0].status).toBe('taken');
    expect(db._tables.orders[1].status).toBe('taken');
  });

  it('a Room order assigned to a partner can still be moved to out_for_delivery by the restaurant', async () => {
    const db = makeDb({
      orders: [roomOrder({ restaurant_id: 'r1', assigned_partner_id: 'p9', status: 'arrived_at_campus' })],
      delivery_otps: [seedOtp('0427')],
    });
    const res = await svc.verifyAndDeliverAutoForRestaurant(db, { restaurantId: 'r1', submittedOtp: '0427' });
    expect(res.ok).toBe(true);
    expect(res.targetStatus).toBe('out_for_delivery');
    expect(db._tables.orders[0].status).toBe('out_for_delivery');
  });
});

// ─── Restaurant OTP rate limiting ─────────────────────────────────────────────

describe('restaurant OTP rate limiting', () => {
  it('allows attempts under the limit and blocks once the threshold is reached', () => {
    const rid = `rate-test-${Math.random()}`;
    for (let i = 0; i < svc.MAX_ATTEMPTS + 10 && i < 15; i++) {
      expect(svc.checkRestaurantOtpRateLimit(rid).allowed).toBe(true);
      svc.recordRestaurantOtpFailure(rid);
    }
    const blocked = svc.checkRestaurantOtpRateLimit(rid);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThan(0);
  });

  it('resets cleanly on success', () => {
    const rid = `rate-test-${Math.random()}`;
    for (let i = 0; i < 15; i++) svc.recordRestaurantOtpFailure(rid);
    expect(svc.checkRestaurantOtpRateLimit(rid).allowed).toBe(false);
    svc.resetRestaurantOtpRateLimit(rid);
    expect(svc.checkRestaurantOtpRateLimit(rid).allowed).toBe(true);
  });
});
