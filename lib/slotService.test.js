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
