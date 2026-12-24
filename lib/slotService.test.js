import { describe, it, expect } from 'vitest';
import {
  isBookableNow,
  hasCapacity,
  capacityRemaining,
  isRegistrationOpen,
  aggregatePartnerCounts,
  deriveSlotAvailability,
  windowsOverlap,
  timeToMinutes,
  planTemplateDeletion,
  isRestaurantSlotEnabled,
  assertRestaurantSlotAvailable,
} from './slotService.js';

// Fixed reference "now" for deterministic tests: 2026-11-17T11:30:00+05:30
const NOW = Date.parse('2026-11-17T06:00:00Z'); // 11:30 IST
const slotStart = (iso) => Date.parse(iso);

describe('isBookableNow — slot cutoff rule', () => {
  it('is bookable before the start time', () => {
    // slot 12:00 IST (06:30Z), now 11:30 IST → bookable
    expect(isBookableNow({ startTs: '2026-11-17T06:30:00Z', now: NOW })).toBe(true);
  });

  it('is NOT bookable exactly at/after the start time', () => {
    expect(isBookableNow({ startTs: '2026-11-17T06:00:00Z', now: NOW })).toBe(false); // starts now
    expect(isBookableNow({ startTs: '2026-11-17T05:00:00Z', now: NOW })).toBe(false); // already started
  });

  it('respects bookingCloseMinutesBefore (close 15m early)', () => {
    // slot starts 11:40 IST (06:10Z); cutoff 15m before = 11:25 IST; now 11:30 → closed
    expect(isBookableNow({ startTs: '2026-11-17T06:10:00Z', now: NOW, bookingCloseMinutesBefore: 15 })).toBe(false);
    // same slot with no early close → still open
    expect(isBookableNow({ startTs: '2026-11-17T06:10:00Z', now: NOW, bookingCloseMinutesBefore: 0 })).toBe(true);
  });

  it('matches the requirement §7 cutoff table', () => {
    // At 12:30, the 12–1 slot is closed and 1–2 is the first bookable.
    const at1230 = Date.parse('2026-11-17T07:00:00Z');
    expect(isBookableNow({ startTs: '2026-11-17T06:30:00Z', now: at1230 })).toBe(false); // 12-1 closed
    expect(isBookableNow({ startTs: '2026-11-17T07:30:00Z', now: at1230 })).toBe(true);  // 1-2 open
  });
});

describe('hasCapacity / capacityRemaining', () => {
  it('treats null maxOrders as unlimited', () => {
    expect(hasCapacity({ confirmedOrders: 999, maxOrders: null })).toBe(true);
    expect(capacityRemaining({ confirmedOrders: 999, maxOrders: null })).toBe(null);
  });
  it('blocks when full and reports remaining', () => {
    expect(hasCapacity({ confirmedOrders: 20, maxOrders: 20 })).toBe(false);
    expect(hasCapacity({ confirmedOrders: 18, maxOrders: 20 })).toBe(true);
    expect(capacityRemaining({ confirmedOrders: 18, maxOrders: 20 })).toBe(2);
    expect(capacityRemaining({ confirmedOrders: 25, maxOrders: 20 })).toBe(0);
  });
});

describe('isRegistrationOpen', () => {
  it('is open within the window and closed at start by default', () => {
    // opens 7 days before, closes at start
    expect(isRegistrationOpen({ startTs: '2026-11-17T06:30:00Z', now: NOW })).toBe(true);
    expect(isRegistrationOpen({ startTs: '2026-11-17T05:00:00Z', now: NOW })).toBe(false); // started
  });
  it('is closed before the open window begins', () => {
    // slot 30 days out, reg opens only 7 days before → closed now
    expect(isRegistrationOpen({ startTs: '2026-12-17T06:30:00Z', now: NOW })).toBe(false);
  });
});

describe('aggregatePartnerCounts — registered vs online separation', () => {
  const regs = [
    { status: 'registered', partner: { is_online: true, active: true, gender: 'male' } },
    { status: 'registered', partner: { is_online: true, active: true, gender: 'female' } },
    { status: 'registered', partner: { is_online: false, active: true, gender: 'male' } }, // registered, offline
    { status: 'registered', partner: { is_online: true, active: false, gender: 'female' } }, // inactive → ignored
    { status: 'cancelled', partner: { is_online: true, active: true, gender: 'male' } },      // cancelled → ignored
  ];
  it('counts registered (active) separately from online', () => {
    const c = aggregatePartnerCounts(regs);
    expect(c.registered).toBe(3);      // 3 active & registered (offline one included)
    expect(c.online).toBe(2);          // 2 online
    expect(c.roomMaleOnline).toBe(1);
    expect(c.roomFemaleOnline).toBe(1);
    expect(c.blockOnline).toBe(2);     // gender-agnostic
  });
  it('an offline registered partner is NOT counted as available', () => {
    const c = aggregatePartnerCounts([
      { status: 'registered', partner: { is_online: false, active: true, gender: 'male' } },
    ]);
    expect(c.registered).toBe(1);
    expect(c.online).toBe(0);
    expect(c.roomMaleOnline).toBe(0);
    expect(c.blockOnline).toBe(0);
  });
});

describe('deriveSlotAvailability — Room and Block computed separately', () => {
  const base = {
    isActive: true,
    startTs: '2026-11-17T06:30:00Z', // future vs NOW
    now: NOW,
    confirmedOrders: 0,
    maxOrders: 20,
    restaurantAvailable: true,
  };

  it('requirement §6 example: 0 matching room, 2 other-gender online → Room unavailable, Block available', () => {
    // Customer is in a boys hostel (needs male). Only females online.
    const r = deriveSlotAvailability({ ...base, counts: { roomMaleOnline: 0, roomFemaleOnline: 2, blockOnline: 2 } });
    expect(r.roomBoys).toBe(false);
    expect(r.roomGirls).toBe(true);
    expect(r.block).toBe(true);
    expect(r.bookable).toBe(true);
  });

  it('does not hide Block when Room is unavailable', () => {
    const r = deriveSlotAvailability({ ...base, counts: { roomMaleOnline: 0, roomFemaleOnline: 0, blockOnline: 3 } });
    expect(r.roomBoys).toBe(false);
    expect(r.roomGirls).toBe(false);
    expect(r.block).toBe(true);
    expect(r.bookable).toBe(true);
  });

  it('room and block not bookable when no registered partner, but normal IS bookable', () => {
    // No partners registered for the slot → Room and Block unavailable.
    // Normal delivery has no partner requirement — slot is still bookable for normal.
    const r = deriveSlotAvailability({ ...base, counts: { roomMaleOnline: 0, roomFemaleOnline: 0, blockOnline: 0, registeredMale: 0, registeredFemale: 0, registeredBlock: 0 } });
    expect(r.bookable).toBe(true);
    expect(r.normal).toBe(true);
    expect(r.roomBoys).toBe(false);
    expect(r.roomGirls).toBe(false);
    expect(r.block).toBe(false);
    expect(r.reasons).toContain('no_eligible_registered_partner');
  });

  it('room and block ARE bookable when partners are registered but offline (future slot)', () => {
    // Partners registered for a tomorrow slot — not online yet today.
    // With the new registered-count rule they should be bookable.
    const r = deriveSlotAvailability({ ...base, counts: { roomMaleOnline: 0, roomFemaleOnline: 0, blockOnline: 0, registeredMale: 2, registeredFemale: 1, registeredBlock: 3 } });
    expect(r.roomBoys).toBe(true);
    expect(r.roomGirls).toBe(true);
    expect(r.block).toBe(true);
    expect(r.bookable).toBe(true);
  });

  it('capacity full blocks every delivery type', () => {
    const r = deriveSlotAvailability({ ...base, confirmedOrders: 20, maxOrders: 20, counts: { roomMaleOnline: 5, roomFemaleOnline: 5, blockOnline: 10 } });
    expect(r.bookable).toBe(false);
    expect(r.reasons).toContain('capacity_full');
  });

  it('restaurant slot off blocks booking', () => {
    const r = deriveSlotAvailability({ ...base, restaurantAvailable: false, counts: { roomMaleOnline: 5, roomFemaleOnline: 5, blockOnline: 10 } });
    expect(r.bookable).toBe(false);
    expect(r.reasons).toContain('restaurant_slot_off');
  });

  it('a started slot is not bookable even with partners online', () => {
    const r = deriveSlotAvailability({ ...base, startTs: '2026-11-17T05:00:00Z', counts: { roomMaleOnline: 5, roomFemaleOnline: 5, blockOnline: 10 } });
    expect(r.bookable).toBe(false);
    expect(r.reasons).toContain('slot_started_or_expired');
  });

  it('inactive slot is not bookable', () => {
    const r = deriveSlotAvailability({ ...base, isActive: false, counts: { roomMaleOnline: 5, roomFemaleOnline: 5, blockOnline: 10 } });
    expect(r.bookable).toBe(false);
    expect(r.reasons).toContain('slot_inactive');
  });
});

describe('windowsOverlap / timeToMinutes — admin overlap detection', () => {
  it('parses times to minutes', () => {
    expect(timeToMinutes('12:00')).toBe(720);
    expect(timeToMinutes('13:30')).toBe(810);
    expect(timeToMinutes('00:00')).toBe(0);
  });
  it('detects overlapping windows', () => {
    expect(windowsOverlap({ startMin: 720, endMin: 780 }, { startMin: 750, endMin: 810 })).toBe(true);
  });
  it('treats back-to-back windows as non-overlapping', () => {
    expect(windowsOverlap({ startMin: 720, endMin: 780 }, { startMin: 780, endMin: 840 })).toBe(false);
  });
});

describe('planTemplateDeletion — admin slot deletion rule (requirement §1)', () => {
  const clean = { instances: 3, totalRegistrations: 0, futureRegistrations: 0, totalOrders: 0, futureOrders: 0 };

  it('hard-deletes a future slot with no registrations or orders', () => {
    const plan = planTemplateDeletion(clean, false);
    expect(plan.action).toBe('hard');
    expect(plan.deleted).toBe(true);
  });

  it('blocks deletion of a slot with upcoming registrations until forced', () => {
    const impact = { ...clean, totalRegistrations: 2, futureRegistrations: 2 };
    const plan = planTemplateDeletion(impact, false);
    expect(plan.action).toBe('blocked');
    expect(plan.error_code).toBe('IMPACT_CONFIRM_REQUIRED');
  });

  it('force-deletes (hard) a slot that has registrations but NO orders', () => {
    // "Slot with registrations but no orders: safely remove it."
    const impact = { ...clean, totalRegistrations: 5, futureRegistrations: 5 };
    const plan = planTemplateDeletion(impact, true);
    expect(plan.action).toBe('hard');
  });

  it('blocks a slot with upcoming orders until forced', () => {
    const impact = { ...clean, totalOrders: 4, futureOrders: 4 };
    const plan = planTemplateDeletion(impact, false);
    expect(plan.action).toBe('blocked');
  });

  it('soft-deletes (deactivates) when order history exists, even when forced', () => {
    // "Slot with confirmed or active orders: prevent destructive deletion."
    const impact = { ...clean, totalOrders: 4, futureOrders: 4 };
    const plan = planTemplateDeletion(impact, true);
    expect(plan.action).toBe('soft');
    expect(plan.soft_deleted).toBe(true);
  });

  it('soft-deletes a slot whose only orders are historical (no future impact, not forced)', () => {
    const impact = { ...clean, totalOrders: 6, futureOrders: 0, futureRegistrations: 0 };
    const plan = planTemplateDeletion(impact, false);
    expect(plan.action).toBe('soft');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Restaurant-specific slot availability ENFORCED AT CHECKOUT (bug fix: 042)
//
// Regression coverage for: "restaurant disables a slot for a college but
// customers can still order that restaurant in that slot." The checkout guard
// re-reads restaurant_slot_availability (opt-out model) and NEVER trusts any
// client-supplied availability. slot_instance_id is college-specific, so keying
// on (restaurant_id, slot_instance_id) inherently scopes per restaurant+college.
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal Supabase stub for the single query the guard makes. */
function makeSupabase(rows = []) {
  return {
    from(table) {
      if (table !== 'restaurant_slot_availability') {
        throw new Error(`unexpected table ${table}`);
      }
      const f = {};
      const builder = {
        select() { return builder; },
        eq(col, val) { f[col] = val; return builder; },
        async maybeSingle() {
          const m = rows.find(
            (r) => r.slot_instance_id === f.slot_instance_id && r.restaurant_id === f.restaurant_id
          );
          return { data: m ? { is_available: m.is_available } : null, error: null };
        },
      };
      return builder;
    },
  };
}

/** A Supabase stub whose read fails, to exercise the fail-safe (degraded) path. */
function makeErrorSupabase() {
  const builder = {
    select() { return builder; },
    eq() { return builder; },
    async maybeSingle() { return { data: null, error: { message: 'transient read error' } }; },
  };
  return { from() { return builder; } };
}

describe('isRestaurantSlotEnabled — opt-out model (pure)', () => {
  it('absent row ⇒ enabled (default on)', () => {
    expect(isRestaurantSlotEnabled(null)).toBe(true);
    expect(isRestaurantSlotEnabled(undefined)).toBe(true);
  });
  it('explicit is_available=false ⇒ disabled', () => {
    expect(isRestaurantSlotEnabled({ is_available: false })).toBe(false);
  });
  it('is_available=true ⇒ enabled', () => {
    expect(isRestaurantSlotEnabled({ is_available: true })).toBe(true);
  });
});

describe('assertRestaurantSlotAvailable — checkout enforcement (bug 042)', () => {
  const REST_A = 'aaaaaaaa-0000-0000-0000-000000000001';
  const REST_B = 'bbbbbbbb-0000-0000-0000-000000000002';
  const SLOT_COLLEGE_A = 'slotinst-collegeA-0000-0000-00000000a1';
  const SLOT_COLLEGE_B = 'slotinst-collegeB-0000-0000-00000000b2';
  const scheduled = (extra) => ({ orderMode: 'scheduled', ...extra });

  it('1) enabled restaurant + enabled college slot → order succeeds (no row ⇒ available)', async () => {
    const supabase = makeSupabase([]); // nothing disabled
    const res = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A })
    );
    expect(res.ok).toBe(true);
  });

  it('1b) explicit is_available=true → order succeeds', async () => {
    const supabase = makeSupabase([
      { restaurant_id: REST_A, slot_instance_id: SLOT_COLLEGE_A, is_available: true },
    ]);
    const res = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A })
    );
    expect(res.ok).toBe(true);
  });

  it('2) disabled restaurant slot (same college) → rejected with 409 SLOT_UNAVAILABLE', async () => {
    const supabase = makeSupabase([
      { restaurant_id: REST_A, slot_instance_id: SLOT_COLLEGE_A, is_available: false },
    ]);
    const res = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A })
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(409);
    expect(res.error_code).toBe('SLOT_UNAVAILABLE');
    expect(res.message).toMatch(/not accepting orders/i);
  });

  it('3) disabled at College A but enabled at College B → A rejected, B succeeds', async () => {
    // Disabling writes a row for College A's slot_instance only.
    const supabase = makeSupabase([
      { restaurant_id: REST_A, slot_instance_id: SLOT_COLLEGE_A, is_available: false },
    ]);
    const atA = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A })
    );
    const atB = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_B })
    );
    expect(atA.ok).toBe(false);
    expect(atB.ok).toBe(true);
  });

  it('4) Restaurant A disabled, Restaurant B enabled → B remains bookable', async () => {
    const supabase = makeSupabase([
      { restaurant_id: REST_A, slot_instance_id: SLOT_COLLEGE_A, is_available: false },
    ]);
    const a = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A })
    );
    const b = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_B, slotInstanceId: SLOT_COLLEGE_A })
    );
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(true);
  });

  it('5) re-enabled slot → new order succeeds', async () => {
    const supabase = makeSupabase([
      { restaurant_id: REST_A, slot_instance_id: SLOT_COLLEGE_A, is_available: true }, // toggled back on
    ]);
    const res = await assertRestaurantSlotAvailable(
      scheduled({ supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A })
    );
    expect(res.ok).toBe(true);
  });

  it('6) non-scheduled (available_now / legacy) orders are never gated — existing orders stay fulfillable', async () => {
    // Even if a disabling row exists, an available_now order is not a slot
    // booking and must pass. (Existing scheduled orders are untouched because
    // the DB guard is BEFORE INSERT only; it never re-validates saved rows.)
    const supabase = makeSupabase([
      { restaurant_id: REST_A, slot_instance_id: SLOT_COLLEGE_A, is_available: false },
    ]);
    const now = await assertRestaurantSlotAvailable({
      supabase, restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A, orderMode: 'available_now',
    });
    const legacy = await assertRestaurantSlotAvailable({
      supabase, restaurantId: REST_A, slotInstanceId: null, orderMode: null,
    });
    expect(now.ok).toBe(true);
    expect(legacy.ok).toBe(true);
  });

  it('7) stale client availability cannot bypass validation (guard re-reads the DB; takes no client flag)', async () => {
    // The caller cannot pass any "isAvailable" hint — the signature has no such
    // field. The guard always re-reads restaurant_slot_availability, so a forged
    // "available" client payload is irrelevant: a disabled row still rejects.
    const supabase = makeSupabase([
      { restaurant_id: REST_A, slot_instance_id: SLOT_COLLEGE_A, is_available: false },
    ]);
    const res = await assertRestaurantSlotAvailable({
      supabase,
      restaurantId: REST_A,
      slotInstanceId: SLOT_COLLEGE_A,
      orderMode: 'scheduled',
      // deliberately include a bogus client-supplied flag — it must be ignored
      isAvailable: true,
      clientSaysAvailable: true,
    });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('SLOT_UNAVAILABLE');
  });

  it('fail-safe: a transient read error defers to the DB trigger (does not hard-block checkout)', async () => {
    const res = await assertRestaurantSlotAvailable(
      scheduled({ supabase: makeErrorSupabase(), restaurantId: REST_A, slotInstanceId: SLOT_COLLEGE_A })
    );
    expect(res.ok).toBe(true);
    expect(res.degraded).toBe(true);
  });

  it('no restaurant resolved yet → defers to the DB trigger (NEW.restaurant_id)', async () => {
    const res = await assertRestaurantSlotAvailable(
      scheduled({ supabase: makeSupabase([]), restaurantId: null, slotInstanceId: SLOT_COLLEGE_A })
    );
    expect(res.ok).toBe(true);
  });
});
