/**
 * Slot Service — core logic for the slot-based delivery system.
 *
 * DESIGN
 *   - Pure decision functions (cutoff, capacity, room/block availability,
 *     registration window) are exported and unit-tested WITHOUT a database.
 *   - DB-backed helpers compose those pure functions with Supabase reads/writes
 *     using the service-role client (same as the rest of the backend).
 *
 * SEPARATION OF CONCERNS (critical business rules)
 *   - Registered  = a partner has committed to a slot (partner_slot_registrations).
 *   - Online      = partners.is_online is true right now.
 *   - A partner is "available for a scheduled slot" only when registered AND
 *     online AND eligible (room: gender matches; block: any gender) AND same college.
 *   - Room and Block availability are computed SEPARATELY.
 *
 * This module never changes pricing, payouts, or settlement.
 */

const { getSupabase } = require('./supabase');

const SRM_AP_COLLEGE_ID = '00000000-0000-0000-0000-0000000000a1';
const DEFAULT_REG_OPEN_MIN_BEFORE = 10080; // 7 days
const DEFAULT_REG_CLOSE_MIN_BEFORE = 0;    // closes at start
const DEFAULT_BOOKING_CLOSE_MIN_BEFORE = 0; // cannot book once started

// ─────────────────────────────────────────────────────────────────────────────
// PURE LOGIC (no DB) — unit tested in slotService.test.js
// ─────────────────────────────────────────────────────────────────────────────

/** Coerce a value to a millisecond timestamp. Accepts Date | ISO string | number. */
function toMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? NaN : t;
}

/**
 * Can a customer still book this slot at `now`?
 * The cutoff is `start - bookingCloseMinutesBefore`. Default 0 ⇒ cutoff = start.
 * Once the cutoff passes the slot is no longer bookable (requirement §7 cutoff rule).
 */
function isBookableNow({ startTs, now = Date.now(), bookingCloseMinutesBefore = DEFAULT_BOOKING_CLOSE_MIN_BEFORE }) {
  const start = toMs(startTs);
  const nowMs = toMs(now);
  if (Number.isNaN(start) || Number.isNaN(nowMs)) return false;
  const cutoff = start - (bookingCloseMinutesBefore || 0) * 60_000;
  return nowMs < cutoff;
}

/** Is there remaining order capacity? null maxOrders ⇒ unlimited. */
function hasCapacity({ confirmedOrders = 0, maxOrders = null }) {
  if (maxOrders === null || maxOrders === undefined) return true;
  return Number(confirmedOrders) < Number(maxOrders);
}

/** Remaining capacity (null ⇒ unlimited, returned as null). */
function capacityRemaining({ confirmedOrders = 0, maxOrders = null }) {
  if (maxOrders === null || maxOrders === undefined) return null;
  return Math.max(Number(maxOrders) - Number(confirmedOrders), 0);
}

/**
 * Is partner registration currently open for a slot?
 * Opens `regOpenMinutesBefore` before start, closes `regCloseMinutesBefore` before start.
 */
function isRegistrationOpen({
  startTs,
  now = Date.now(),
  regOpenMinutesBefore = DEFAULT_REG_OPEN_MIN_BEFORE,
  regCloseMinutesBefore = DEFAULT_REG_CLOSE_MIN_BEFORE,
}) {
  const start = toMs(startTs);
  const nowMs = toMs(now);
  if (Number.isNaN(start) || Number.isNaN(nowMs)) return false;
  const opensAt = start - (regOpenMinutesBefore || 0) * 60_000;
  const closesAt = start - (regCloseMinutesBefore || 0) * 60_000;
  return nowMs >= opensAt && nowMs < closesAt;
}

/**
 * Aggregate registered-partner counts for a single slot instance.
 * `registrations` is an array of rows shaped:
 *   { status, partner: { is_online, active, gender } }
 * Returns counts used for display + availability. Only status='registered' and
 * active partners are counted; "online" additionally requires is_online.
 */
function aggregatePartnerCounts(registrations = []) {
  let registered = 0;
  let online = 0;
  let roomMaleOnline = 0;
  let roomFemaleOnline = 0;
  let blockOnline = 0;
  // Registered-but-possibly-offline counts.
  // Used for SCHEDULED (future) slot availability: a partner who registered for
  // a 2 PM tomorrow slot doesn't need to be online at 10 AM today — they just
  // need to have signed up.  "online" checks are only relevant for Instant/
  // Available-Now delivery (computeAvailableNow in customerSlots.js).
  let registeredMale = 0;
  let registeredFemale = 0;
  let registeredBlock = 0; // gender-agnostic — any registered active partner

  for (const r of registrations) {
    if (!r || r.status !== 'registered') continue;
    const p = r.partner || {};
    if (p.active === false) continue;
    registered += 1;
    registeredBlock += 1;
    if (p.gender === 'male') registeredMale += 1;
    else if (p.gender === 'female') registeredFemale += 1;

    if (p.is_online === true) {
      online += 1;
      blockOnline += 1; // block eligibility is gender-agnostic
      if (p.gender === 'male') roomMaleOnline += 1;
      else if (p.gender === 'female') roomFemaleOnline += 1;
    }
  }
  return { registered, online, roomMaleOnline, roomFemaleOnline, blockOnline, registeredMale, registeredFemale, registeredBlock };
}

/**
 * Derive per-slot availability for the customer, computing Room and Block
 * availability SEPARATELY (requirement §6). A slot is bookable for a delivery
 * type only when every gate passes for that type.
 *
 * Inputs:
 *   isActive, startTs, now, bookingCloseMinutesBefore, confirmedOrders, maxOrders,
 *   restaurantAvailable (bool | null),
 *   counts: { roomMaleOnline, roomFemaleOnline, blockOnline }
 *
 * Returns:
 *   {
 *     bookable,            // true if ANY delivery type is bookable
 *     roomBoys, roomGirls, // room bookable for boys/girls hostels respectively
 *     block,               // block bookable
 *     capacityRemaining,   // number | null
 *     reasons: []          // human-readable gate failures (for debugging/UX)
 *   }
 */
function deriveSlotAvailability({
  isActive = true,
  startTs,
  now = Date.now(),
  bookingCloseMinutesBefore = DEFAULT_BOOKING_CLOSE_MIN_BEFORE,
  confirmedOrders = 0,
  maxOrders = null,
  restaurantAvailable = true,
  counts = {},
}) {
  const reasons = [];
  // ── Partner eligibility ────────────────────────────────────────────────────
  // For SCHEDULED (future) slots we use the REGISTERED partner count — the
  // partner signed up for that slot time window so they will be available even
  // if they are currently offline.  `counts.registeredMale` etc. are set by the
  // updated aggregatePartnerCounts(); fall back to the online counts for callers
  // that still pass the old shape (keeps all existing tests green).
  const roomMaleElig  = Number(counts.registeredMale  ?? counts.roomMaleOnline  ?? 0);
  const roomFemaleElig = Number(counts.registeredFemale ?? counts.roomFemaleOnline ?? 0);
  const blockElig     = Number(counts.registeredBlock  ?? counts.blockOnline     ?? 0);

  const activeOk = isActive !== false;
  const timeOk = isBookableNow({ startTs, now, bookingCloseMinutesBefore });
  const capOk = hasCapacity({ confirmedOrders, maxOrders });
  const restOk = restaurantAvailable !== false;

  if (!activeOk) reasons.push('slot_inactive');
  if (!timeOk) reasons.push('slot_started_or_expired');
  if (!capOk) reasons.push('capacity_full');
  if (!restOk) reasons.push('restaurant_slot_off');

  const baseGatesOk = activeOk && timeOk && capOk && restOk;

  const roomBoys  = baseGatesOk && roomMaleElig > 0;
  const roomGirls = baseGatesOk && roomFemaleElig > 0;
  const block     = baseGatesOk && blockElig > 0;
  // Normal delivery has no partner requirement — the slot is bookable whenever
  // the base gates (active, time, capacity, restaurantAvailable) all pass.
  const normal = baseGatesOk;

  if (baseGatesOk && !roomBoys && !roomGirls && !block) {
    reasons.push('no_eligible_registered_partner');
  }

  return {
    // A slot is bookable for SOME delivery type when at least one type's gates pass.
    bookable: roomBoys || roomGirls || block || normal,
    roomBoys,
    roomGirls,
    block,
    normal,
    capacityRemaining: capacityRemaining({ confirmedOrders, maxOrders }),
    reasons,
  };
}

/**
 * Detect whether a candidate template window overlaps an existing one for the
 * same college + recurrence context, which would create booking ambiguity.
 * Pure interval-overlap check on minutes-of-day. Used by the admin create/edit
 * path to explain a conflict before rejecting (requirement §2).
 *
 * `candidate` / `existing`: { startMin, endMin }
 */
function windowsOverlap(candidate, existing) {
  return candidate.startMin < existing.endMin && existing.startMin < candidate.endMin;
}

/** "HH:MM" (24h) or TIME string → minutes since midnight. */
function timeToMinutes(t) {
  if (typeof t !== 'string') return NaN;
  const m = t.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return NaN;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

/**
 * Decide how an admin slot-template deletion must be carried out, given its
 * impact and whether the admin confirmed a forced delete.
 *
 * This is the single source of truth for the deletion rule (requirement §1):
 *   - blocked : future registrations/orders exist and the admin has NOT forced
 *               it yet — the caller returns the impact so the admin can confirm.
 *   - soft    : the slot has order history (any time) — we must NOT hard-delete,
 *               because orders carry FK + an immutable snapshot we preserve.
 *               The template and its FUTURE instances are deactivated instead.
 *   - hard    : the slot has no orders at all — it (and its instances, which
 *               cascade-remove registrations/restaurant availability) can be
 *               permanently deleted so nothing lingers in any app.
 *
 * `impact` is the shape returned by the route's templateImpact():
 *   { instances, totalRegistrations, futureRegistrations, totalOrders, futureOrders }
 */
function planTemplateDeletion(impact = {}, force = false) {
  const futureOrders = Number(impact.futureOrders || 0);
  const futureRegistrations = Number(impact.futureRegistrations || 0);
  const totalOrders = Number(impact.totalOrders || 0);

  if ((futureOrders > 0 || futureRegistrations > 0) && !force) {
    return {
      action: 'blocked',
      error_code: 'IMPACT_CONFIRM_REQUIRED',
      message:
        `This slot has ${futureRegistrations} upcoming registration(s) and ` +
        `${futureOrders} booked order(s). Deleting is blocked. Deactivate it instead, ` +
        `or confirm a forced delete.`,
    };
  }

  if (totalOrders > 0) {
    return {
      action: 'soft',
      soft_deleted: true,
      message: 'Slot had order history; it was deactivated everywhere to preserve records.',
    };
  }

  return { action: 'hard', deleted: true, message: 'Slot permanently deleted.' };
}

// ─────────────────────────────────────────────────────────────────────────────
// DB-BACKED HELPERS (service-role) — require a live Supabase connection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ensure concrete slot_instances exist for the next `days` days for a college.
 * Idempotent (ON CONFLICT DO NOTHING in the SQL function). Safe to call on every
 * slot query — cheap once instances exist.
 */
async function ensureInstances(collegeId, days = 7) {
  const supabase = getSupabase();
  const { error } = await supabase.rpc('generate_slot_instances', {
    p_college_id: collegeId,
    p_days: days,
  });
  if (error) {
    console.error('[slotService] generate_slot_instances error:', error.message);
  }
}

/**
 * Load active slot instances for a college across a date window (inclusive),
 * joined with their template (for reg/booking windows) and enriched with
 * aggregated registered/online partner counts and (optionally) restaurant
 * availability. Returns display-ready rows with derived availability.
 *
 * @param {object} opts
 *   collegeId   (required)
 *   days        default 7
 *   restaurantId optional — when set, restaurant availability gates the slot
 *   now         default Date.now() (injectable for tests)
 */
async function listSlotInstances({ collegeId, days = 7, restaurantId = null, now = Date.now() }) {
  const supabase = getSupabase();
  await ensureInstances(collegeId, days);

  const today = new Date(now);
  const startDate = today.toISOString().split('T')[0];
  const endDateObj = new Date(now + days * 86400_000);
  const endDate = endDateObj.toISOString().split('T')[0];

  const { data: instances, error } = await supabase
    .from('slot_instances')
    .select('id, template_id, college_id, slot_date, start_ts, end_ts, label, max_orders, confirmed_orders, is_active')
    .eq('college_id', collegeId)
    .eq('is_active', true)
    .gte('slot_date', startDate)
    .lte('slot_date', endDate)
    .order('start_ts', { ascending: true });

  if (error) throw error;
  const list = instances || [];
  if (list.length === 0) return [];

  const instanceIds = list.map((s) => s.id);
  const templateIds = [...new Set(list.map((s) => s.template_id).filter(Boolean))];

  // Templates (reg/booking windows)
  const templateMap = new Map();
  if (templateIds.length > 0) {
    const { data: templates } = await supabase
      .from('slot_templates')
      .select('id, reg_open_minutes_before, reg_close_minutes_before, booking_close_minutes_before')
      .in('id', templateIds);
    (templates || []).forEach((t) => templateMap.set(t.id, t));
  }

  // Registrations + partner presence (joined). Service-role bypasses RLS.
  const { data: regs } = await supabase
    .from('partner_slot_registrations')
    .select('slot_instance_id, status, partners!inner(is_online, active, gender)')
    .in('slot_instance_id', instanceIds)
    .eq('status', 'registered');

  const regsByInstance = new Map();
  (regs || []).forEach((r) => {
    const arr = regsByInstance.get(r.slot_instance_id) || [];
    arr.push({ status: r.status, partner: r.partners });
    regsByInstance.set(r.slot_instance_id, arr);
  });

  // Restaurant availability (opt-out): only rows explicitly turned off matter.
  const availByInstance = new Map();
  if (restaurantId) {
    const { data: avail } = await supabase
      .from('restaurant_slot_availability')
      .select('slot_instance_id, is_available')
      .eq('restaurant_id', restaurantId)
      .in('slot_instance_id', instanceIds);
    (avail || []).forEach((a) => availByInstance.set(a.slot_instance_id, a.is_available));
  }

  return list.map((s) => {
    const tmpl = s.template_id ? templateMap.get(s.template_id) : null;
    const counts = aggregatePartnerCounts(regsByInstance.get(s.id) || []);
    const restaurantAvailable = restaurantId
      ? availByInstance.get(s.id) !== false // absent row ⇒ available
      : true;

    const availability = deriveSlotAvailability({
      isActive: s.is_active,
      startTs: s.start_ts,
      now,
      bookingCloseMinutesBefore: tmpl ? tmpl.booking_close_minutes_before : DEFAULT_BOOKING_CLOSE_MIN_BEFORE,
      confirmedOrders: s.confirmed_orders,
      maxOrders: s.max_orders,
      restaurantAvailable,
      counts,
    });

    const registrationOpen = isRegistrationOpen({
      startTs: s.start_ts,
      now,
      regOpenMinutesBefore: tmpl ? tmpl.reg_open_minutes_before : DEFAULT_REG_OPEN_MIN_BEFORE,
      regCloseMinutesBefore: tmpl ? tmpl.reg_close_minutes_before : DEFAULT_REG_CLOSE_MIN_BEFORE,
    });

    return {
      id: s.id,
      templateId: s.template_id,
      collegeId: s.college_id,
      date: s.slot_date,
      startTs: s.start_ts,
      endTs: s.end_ts,
      label: s.label,
      maxOrders: s.max_orders,
      confirmedOrders: s.confirmed_orders,
      registeredCount: counts.registered,
      onlineCount: counts.online,
      roomMaleOnline: counts.roomMaleOnline,
      roomFemaleOnline: counts.roomFemaleOnline,
      blockOnline: counts.blockOnline,
      registrationOpen,
      restaurantAvailable,
      availability,
    };
  });
}

/**
 * Per-instance registration + online counts only (lighter than listSlotInstances),
 * keyed by instance id. Used by partner/restaurant screens that already have the
 * instance list.
 */
async function getCountsForInstances(instanceIds = []) {
  if (!instanceIds.length) return {};
  const supabase = getSupabase();
  const { data: regs, error } = await supabase
    .from('partner_slot_registrations')
    .select('slot_instance_id, status, partners!inner(is_online, active, gender)')
    .in('slot_instance_id', instanceIds)
    .eq('status', 'registered');
  if (error) throw error;

  const byInstance = new Map();
  (regs || []).forEach((r) => {
    const arr = byInstance.get(r.slot_instance_id) || [];
    arr.push({ status: r.status, partner: r.partners });
    byInstance.set(r.slot_instance_id, arr);
  });

  const out = {};
  for (const id of instanceIds) out[id] = aggregatePartnerCounts(byInstance.get(id) || []);
  return out;
}

/** Resolve the college id for an entity, defaulting to SRM AP when absent. */
function resolveCollegeId(explicit) {
  return explicit || SRM_AP_COLLEGE_ID;
}

/**
 * Pure decision: given the restaurant's availability row for a slot, is the
 * restaurant accepting orders for it? Opt-OUT model — absence of a row (null)
 * means available; only an explicit is_available === false blocks ordering.
 * Exported so checkout enforcement is unit-testable without a database.
 */
function isRestaurantSlotEnabled(availabilityRow) {
  if (!availabilityRow) return true;        // no row ⇒ available (default on)
  return availabilityRow.is_available !== false;
}

/**
 * Checkout enforcement: independently verify — immediately before an order is
 * created — that THIS restaurant still has THIS scheduled slot enabled. Never
 * trusts client-sent availability; it re-reads restaurant_slot_availability.
 *
 * Only scheduled slot orders are gated (order_mode='scheduled' + a slot id).
 * Available-Now / legacy orders return { ok: true } untouched. The slot_instance
 * is college-specific, so keying on (restaurant_id, slot_instance_id) inherently
 * scopes the check to the exact restaurant + college + slot — other restaurants
 * and the same restaurant's slots at other colleges are unaffected.
 *
 * Returns:
 *   { ok: true }                                             — allowed
 *   { ok: false, status: 409, error_code: 'SLOT_UNAVAILABLE',
 *     message }                                              — restaurant disabled it
 *   { ok: true, degraded: true }                            — read failed; defer to
 *                                                             the DB trigger (final authority)
 *
 * This is the application-layer early rejection. The DB trigger
 * trg_orders_slot_guard (migration 042) is the race-safe backstop that enforces
 * the same rule atomically inside the INSERT for every payment path.
 */
async function assertRestaurantSlotAvailable({ supabase, restaurantId, slotInstanceId, orderMode }) {
  // Not a scheduled slot order → nothing to enforce here.
  if (orderMode !== 'scheduled' || !slotInstanceId) return { ok: true };
  // No restaurant resolved yet → the DB trigger (NEW.restaurant_id) still guards.
  if (!restaurantId) return { ok: true };

  const { data, error } = await supabase
    .from('restaurant_slot_availability')
    .select('is_available')
    .eq('slot_instance_id', slotInstanceId)
    .eq('restaurant_id', restaurantId)
    .maybeSingle();

  if (error) {
    // Fail safe: do not hard-fail checkout on a transient read error — the DB
    // trigger remains the authoritative, race-safe gate.
    console.error('[slotService] assertRestaurantSlotAvailable read error (deferring to trigger):', error.message);
    return { ok: true, degraded: true };
  }

  if (!isRestaurantSlotEnabled(data)) {
    return {
      ok: false,
      status: 409,
      error_code: 'SLOT_UNAVAILABLE',
      message: 'This restaurant is not accepting orders for the selected time slot.',
    };
  }
  return { ok: true };
}

module.exports = {
  // constants
  SRM_AP_COLLEGE_ID,
  DEFAULT_REG_OPEN_MIN_BEFORE,
  DEFAULT_REG_CLOSE_MIN_BEFORE,
  DEFAULT_BOOKING_CLOSE_MIN_BEFORE,
  // pure
  toMs,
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
  // db-backed
  ensureInstances,
  listSlotInstances,
  getCountsForInstances,
  resolveCollegeId,
  assertRestaurantSlotAvailable,
};
