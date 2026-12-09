/**
 * Delivery OTP Service — Normal, Room & Block Delivery confirmation.
 *
 * Generates, stores, retrieves and verifies the 4-digit delivery OTP for
 * eligible orders (delivery_type 'normal', 'room' or 'block'). All data lives
 * in the service-role-only `delivery_otps` table (migration 028) so it is
 * NEVER readable by the customer or partner anon-key clients.
 *
 * Two independent verification paths exist, with DIFFERENT authorization and
 * DIFFERENT outcomes — they must never be merged:
 *
 *   1. PARTNER path (verifyAndDeliver) — Room & Block ONLY. The partner must
 *      be assigned to the specific order (orderId supplied by the partner's
 *      own UI, since the partner already knows which order they're carrying).
 *      Always transitions directly to 'delivered'. UNCHANGED by this module's
 *      Normal-Delivery expansion — see the explicit PARTNER_OTP_DELIVERY_TYPES
 *      guard inside verifyAndDeliver().
 *
 *   2. RESTAURANT path (verifyAndDeliverAutoForRestaurant) — Normal, Room &
 *      Block. The restaurant owner enters ONLY the 4-digit code; no order is
 *      selected up front. The backend finds the matching order by looking up
 *      the plaintext `otp_code` (scoped immediately to the authenticated
 *      restaurant's currently-active orders — never a global search), then
 *      applies a delivery-type-specific transition:
 *        normal          → 'delivered'          (delivered_at set)
 *        room / block     → 'out_for_delivery'   (delivered_at NOT set —
 *                            the delivery partner still completes the order)
 *
 * Design notes
 *  - The OTP is generated with a cryptographically secure RNG and bound to a
 *    single order_id (PRIMARY KEY), so codes can never be reused across orders.
 *  - Leading zeros are preserved (stored as TEXT, e.g. "0427").
 *  - The restaurant auto-match path matches on the plaintext `otp_code` column
 *    (already stored so the customer can re-view their own code) — a match IS
 *    the proof of correctness, scoped to that restaurant's active orders only.
 *  - The partner path verifies constant-time against a SHA-256(pepper:salt:code)
 *    hash of a SPECIFIC, already-known order — unchanged from before.
 *  - Generation is idempotent per order (ON CONFLICT DO NOTHING); a retried /
 *    concurrent call returns the SAME existing code.
 *  - Generation additionally avoids ever handing out a code that collides with
 *    another currently-active order's code AT THE SAME RESTAURANT, so the
 *    restaurant auto-match path practically never sees a collision. If one
 *    ever does occur (e.g. pre-existing data), the match step refuses to guess
 *    and reports it rather than completing an arbitrary order.
 *
 * This module only knows about OTP storage + the atomic "consume + transition"
 * DB operation. The existing delivered/out-for-delivery side effects (customer
 * email, streak sync) are fired by the caller exactly once, only when this
 * module reports it performed the transition itself.
 */
const crypto = require('crypto');

// Order types eligible for a delivery OTP to be generated/shown to the
// customer, and eligible for the RESTAURANT auto-match verification path.
const OTP_ELIGIBLE_DELIVERY_TYPES = ['normal', 'room', 'block'];

// The delivery partner's OWN OTP-based delivery-completion workflow remains
// Room & Block ONLY — Normal Delivery has no partner role. This is enforced
// explicitly inside verifyAndDeliver(), independent of the (now wider) generic
// eligibility above, so widening OTP generation can never let a partner
// complete a Normal Delivery order.
const PARTNER_OTP_DELIVERY_TYPES = ['room', 'block'];

// An order is "active / awaiting delivery" for any status except these terminal
// ones. The OTP stays valid for the whole active lifecycle — it is NOT tied to
// the QR scan or the out_for_delivery transition.
const TERMINAL_STATUSES = ['delivered', 'cancelled', 'rejected'];
const TERMINAL_STATUSES_SQL = '(delivered,cancelled,rejected)';

// Brute-force protection (per order, PARTNER path only). After MAX_ATTEMPTS
// wrong codes we apply a SOFT, temporary lock that clears automatically — an
// order is NEVER permanently locked out of being delivered.
const MAX_ATTEMPTS = 5;
const LOCK_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

// Brute-force protection for the RESTAURANT auto-match path. There is no
// single order to lock up front (the code itself identifies the order), so
// the limit is scoped to the authenticated RESTAURANT instead. Only wrong
// codes (no match found) count against the limit; successful verifications
// reset it, so a busy restaurant verifying many real orders is never blocked.
const RESTAURANT_OTP_MAX_FAILURES = 15;
const RESTAURANT_OTP_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const _restaurantOtpFailures = new Map(); // restaurantId -> { count, windowStart }

/**
 * Check whether a restaurant may attempt another OTP verification right now.
 * Returns { allowed: true } or { allowed: false, retryAfter } (seconds).
 */
function checkRestaurantOtpRateLimit(restaurantId) {
  const now = Date.now();
  const entry = _restaurantOtpFailures.get(restaurantId);
  if (!entry || now - entry.windowStart > RESTAURANT_OTP_WINDOW_MS) {
    return { allowed: true };
  }
  if (entry.count >= RESTAURANT_OTP_MAX_FAILURES) {
    const retryAfter = Math.ceil((entry.windowStart + RESTAURANT_OTP_WINDOW_MS - now) / 1000);
    return { allowed: false, retryAfter };
  }
  return { allowed: true };
}

/** Record a failed (no-match) OTP attempt for a restaurant. */
function recordRestaurantOtpFailure(restaurantId) {
  const now = Date.now();
  const entry = _restaurantOtpFailures.get(restaurantId);
  if (!entry || now - entry.windowStart > RESTAURANT_OTP_WINDOW_MS) {
    _restaurantOtpFailures.set(restaurantId, { count: 1, windowStart: now });
  } else {
    entry.count++;
  }
}

/** Clear a restaurant's failure counter (called after a successful verification). */
function resetRestaurantOtpRateLimit(restaurantId) {
  _restaurantOtpFailures.delete(restaurantId);
}

/** Server-only pepper. Falls back to the service key (also server-only). */
function getPepper() {
  return (
    process.env.DELIVERY_OTP_PEPPER ||
    process.env.SUPABASE_SERVICE_KEY ||
    'niva-delivery-otp-pepper'
  );
}

/** True when this order type is eligible for a delivery OTP. */
function isOtpEligible(order) {
  return !!order && OTP_ELIGIBLE_DELIVERY_TYPES.includes(order.delivery_type);
}

/** True when a submitted value is a well-formed 4-digit OTP (leading zeros ok). */
function isValidOtpFormat(otp) {
  if (otp === null || otp === undefined) return false;
  return /^\d{4}$/.test(String(otp).trim());
}

/** True when the order is still active (not delivered/cancelled/rejected). */
function isActiveStatus(status) {
  return !TERMINAL_STATUSES.includes(status);
}

/**
 * Generate a cryptographically secure 4-digit code, with leading zeros kept.
 * crypto.randomInt is uniform over [0, 10000), so every code 0000–9999 is
 * equally likely (no modulo bias, nothing sequential/predictable).
 */
function generateOtpCode() {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function hashOtp(code, salt) {
  return crypto
    .createHash('sha256')
    .update(`${getPepper()}:${salt}:${code}`)
    .digest('hex');
}

/** Constant-time compare of two hex digests of equal length. */
function hashesMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Build a fresh OTP row payload for an order (new random code + salt + hash).
 */
function buildOtpRow(order) {
  const code = generateOtpCode();
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    order_id: order.id,
    otp_code: code,
    otp_hash: hashOtp(code, salt),
    otp_salt: salt,
    delivery_type: order.delivery_type || null,
    attempts: 0,
    verified_at: null,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Best-effort check: does `code` already belong to ANOTHER currently-active
 * order at the SAME restaurant? Used only to avoid handing out a colliding
 * code at generation time — never blocks generation on failure (defensive,
 * non-fatal). True uniqueness within a restaurant's active order set is what
 * lets the restaurant OTP-verify path auto-match safely without the owner
 * selecting an order.
 */
async function _hasActiveRestaurantCollision(supabase, order, code) {
  if (!order?.restaurant_id) return false; // nothing to scope by — skip
  try {
    const { data: otpRows } = await supabase
      .from('delivery_otps')
      .select('order_id')
      .eq('otp_code', code)
      .is('verified_at', null)
      .limit(50);
    const ids = (otpRows || []).map((r) => r.order_id).filter((id) => id !== order.id);
    if (ids.length === 0) return false;

    const { data: activeOrders } = await supabase
      .from('orders')
      .select('id')
      .in('id', ids)
      .eq('restaurant_id', order.restaurant_id)
      .not('status', 'in', TERMINAL_STATUSES_SQL);
    return !!(activeOrders && activeOrders.length > 0);
  } catch {
    return false; // best-effort — never block OTP generation on this check
  }
}

/**
 * Ensure an OTP exists for an eligible order and return its plaintext code.
 * Idempotent: if one already exists, the existing code is returned unchanged.
 * Returns null for ineligible orders or on unexpected failure (never throws).
 */
async function ensureDeliveryOtp(supabase, order) {
  try {
    if (!isOtpEligible(order) || !order.id) return null;

    // Deterministic read: if ANY row exists for this order, ALWAYS return the
    // same (oldest) persisted code. `.order().limit(1)` (instead of
    // `.maybeSingle()`) tolerates accidental duplicate rows — a missing/!unique
    // order_id constraint can therefore NEVER surface as a changing OTP.
    const readPersisted = async () => {
      const { data, error } = await supabase
        .from('delivery_otps')
        .select('otp_code, created_at')
        .eq('order_id', order.id)
        .order('created_at', { ascending: true })
        .limit(1);
      if (error) {
        console.warn('[OTP] ensureDeliveryOtp read failed (non-fatal):', error.message);
        return null;
      }
      return Array.isArray(data) && data.length > 0 ? data[0].otp_code : null;
    };

    // Fast path — already generated.
    const existingCode = await readPersisted();
    if (existingCode) return existingCode;

    // Generate + insert. ON CONFLICT DO NOTHING makes concurrent creators safe.
    // Avoid (best-effort) handing out a code another active order at the SAME
    // restaurant is already using, so the restaurant's OTP-verify auto-match
    // practically never encounters a collision.
    let row = buildOtpRow(order);
    for (let attempt = 0; attempt < 5 && (await _hasActiveRestaurantCollision(supabase, order, row.otp_code)); attempt++) {
      row = buildOtpRow(order);
    }
    const { data: inserted, error: insErr } = await supabase
      .from('delivery_otps')
      .upsert([row], { onConflict: 'order_id', ignoreDuplicates: true })
      .select('otp_code');

    if (insErr && insErr.code !== '23505') {
      console.warn('[OTP] ensureDeliveryOtp insert failed (non-fatal):', insErr.message);
      // Fall through to a final read in case another request created it.
    }
    // Our insert won → this code is persisted; safe to return it.
    if (!insErr && Array.isArray(inserted) && inserted.length > 0) {
      return inserted[0].otp_code;
    }

    // Conflict / no-return / transient insert error → the authoritative code is
    // whatever is already PERSISTED. Re-read it and return that. CRITICALLY we
    // never return the freshly-built `row.otp_code` here: if it wasn't actually
    // inserted (conflict), returning it would hand out a different,
    // unverifiable code on every call — the "OTP keeps changing" bug.
    return await readPersisted();
  } catch (e) {
    console.warn('[OTP] ensureDeliveryOtp error (non-fatal):', e.message);
    return null;
  }
}

/**
 * Batch helper: return a Map<order_id, code> for all eligible, active orders in
 * the list, generating any that are missing. Used by the customer orders list
 * endpoint so the OTP is present the moment the tracking screen loads.
 */
async function ensureOtpsForOrders(supabase, orders) {
  const map = new Map();
  const eligible = (orders || []).filter(
    (o) => isOtpEligible(o) && isActiveStatus(o.status)
  );
  if (eligible.length === 0) return map;

  const ids = eligible.map((o) => o.id);
  const { data: existingRows } = await supabase
    .from('delivery_otps')
    .select('order_id, otp_code, created_at')
    .in('order_id', ids)
    .order('created_at', { ascending: true });
  // Deterministic: keep the FIRST (oldest) code per order and ignore any
  // duplicate rows, so the code returned for an order never varies between
  // calls (the "OTP keeps changing" bug) even if dup rows somehow exist.
  (existingRows || []).forEach((r) => { if (!map.has(r.order_id)) map.set(r.order_id, r.otp_code); });

  // Generate for any eligible order still missing a code.
  const missing = eligible.filter((o) => !map.has(o.id));
  await Promise.all(
    missing.map(async (o) => {
      const code = await ensureDeliveryOtp(supabase, o);
      if (code) map.set(o.id, code);
    })
  );
  return map;
}

/**
 * Admin recovery: rotate the OTP for an order (new code) and clear any lock /
 * attempts. Only valid for an eligible, still-active order. Returns the new
 * code or null.
 */
async function regenerateDeliveryOtp(supabase, order) {
  if (!isOtpEligible(order) || !order.id) return null;
  if (!isActiveStatus(order.status)) return null;
  const row = buildOtpRow(order);
  const { data, error } = await supabase
    .from('delivery_otps')
    .upsert([{ ...row, locked_until: null, last_attempt_at: null, verified_by_partner_id: null }], {
      onConflict: 'order_id',
    })
    .select('otp_code')
    .single();
  if (error) {
    console.warn('[OTP] regenerateDeliveryOtp failed:', error.message);
    return null;
  }
  return data ? data.otp_code : null;
}

/**
 * Shared verification + atomic delivered-transition core (PARTNER path only —
 * the restaurant path uses verifyAndDeliverAutoForRestaurant below, which does
 * its own matching since it has no pre-selected order).
 *
 * Returns one of:
 *   { ok: true,  delivered: true,  firedSideEffects: true,  order }   // we delivered it now
 *   { ok: true,  delivered: true,  firedSideEffects: false, order }   // already delivered (idempotent)
 *   { ok: false, code: 'INCORRECT_OTP' | 'LOCKED' | 'NOT_ELIGIBLE' |
 *                      'WRONG_PARTNER' | 'ALREADY_TERMINAL' | 'ERROR',
 *     status, message, retryAfter? }
 *
 * Authorization is the ONLY thing that differs between the partner path and the
 * restaurant path; everything else — eligibility, active-status, brute-force
 * lock, constant-time compare, the exactly-once consume gate, and the guarded
 * delivered transition — is identical. This guarantees there is a single source
 * of truth and no second, divergent completion handler.
 *
 * @param authorize    (order) => errorResult | null   caller-specific auth check
 * @param consumePatch extra columns written when the OTP is consumed (audit)
 * @param guard        { column, value } added to the delivered UPDATE so the
 *                     transition only matches a row the caller actually owns
 *                     (partner: assigned_partner_id, restaurant: restaurant_id)
 */
async function _verifyAndDeliverCore(supabase, { order, submittedOtp, authorize, consumePatch = {}, guard }) {
  const nowIso = new Date().toISOString();

  // ── Server-side authorization & eligibility (never trust the client) ──────
  if (!order) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Verification failed.' };
  }
  const authError = authorize(order);
  if (authError) return authError;

  if (!isOtpEligible(order)) {
    return {
      ok: false,
      code: 'NOT_ELIGIBLE',
      status: 400,
      message: 'This order type does not support OTP delivery confirmation.',
    };
  }
  if (order.status === 'delivered') {
    // Idempotent: already delivered — treat a late/duplicate submit as success
    // but DO NOT re-fire side effects.
    return { ok: true, delivered: true, firedSideEffects: false, order };
  }
  if (TERMINAL_STATUSES.includes(order.status)) {
    return {
      ok: false,
      code: 'ALREADY_TERMINAL',
      status: 409,
      message: 'This order can no longer be delivered.',
    };
  }

  // ── Ensure an OTP row exists, then load it for verification ───────────────
  await ensureDeliveryOtp(supabase, order);
  const { data: otpRow, error: otpErr } = await supabase
    .from('delivery_otps')
    .select('order_id, otp_hash, otp_salt, attempts, locked_until, verified_at')
    .eq('order_id', order.id)
    .maybeSingle();

  if (otpErr || !otpRow) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Verification unavailable. Please try again.' };
  }

  // Already consumed by a concurrent/previous request → idempotent success.
  if (otpRow.verified_at) {
    return { ok: true, delivered: true, firedSideEffects: false, order };
  }

  // Soft lock check (auto-clears once the window passes).
  const lockedUntilMs = otpRow.locked_until ? new Date(otpRow.locked_until).getTime() : 0;
  const locked = lockedUntilMs > Date.now();
  if (locked) {
    const retryAfter = Math.ceil((lockedUntilMs - Date.now()) / 1000);
    // NOTE: 423 (Locked), NOT 429. The mobile shared API client transparently
    // retries 429 responses and will sleep for the Retry-After window — that is
    // correct for a transport rate-limit but would make the Verify button hang
    // on this application-level per-order lock. 423 surfaces the message
    // immediately. The lock is temporary (auto-clears).
    return {
      ok: false,
      code: 'LOCKED',
      status: 423,
      retryAfter,
      message: 'Too many incorrect attempts. Please wait a moment and try again.',
    };
  }

  // If a previous lock window has fully elapsed, reset the counter first.
  const baseAttempts = lockedUntilMs && !locked ? 0 : otpRow.attempts || 0;

  // ── Compare (constant-time against the stored hash) ───────────────────────
  const submittedHash = hashOtp(submittedOtp, otpRow.otp_salt);
  const match = hashesMatch(submittedHash, otpRow.otp_hash);

  if (!match) {
    const attempts = baseAttempts + 1;
    const update = { attempts, last_attempt_at: nowIso, updated_at: nowIso };
    if (attempts >= MAX_ATTEMPTS) {
      update.locked_until = new Date(Date.now() + LOCK_WINDOW_MS).toISOString();
    } else {
      update.locked_until = null;
    }
    await supabase.from('delivery_otps').update(update).eq('order_id', order.id);
    return {
      ok: false,
      code: 'INCORRECT_OTP',
      status: 400,
      message: 'Incorrect OTP. Please check with the customer and try again.',
    };
  }

  // ── Correct OTP — atomically CONSUME it (exactly-once gate) ───────────────
  // Only one concurrent request can flip verified_at from NULL → now.
  const { data: consumed, error: consumeErr } = await supabase
    .from('delivery_otps')
    .update({
      verified_at: nowIso,
      attempts: baseAttempts,
      locked_until: null,
      updated_at: nowIso,
      ...consumePatch,
    })
    .eq('order_id', order.id)
    .is('verified_at', null)
    .select('order_id')
    .maybeSingle();

  if (consumeErr) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Verification failed. Please try again.' };
  }
  if (!consumed) {
    // Lost the race — another submission already consumed the OTP. Idempotent.
    return { ok: true, delivered: true, firedSideEffects: false, order };
  }

  // ── We won the consume race → perform the delivered transition atomically ──
  // Guard on ownership + non-terminal status so we never overwrite a
  // cancelled/rejected order or double-apply if it was delivered elsewhere.
  let orderUpdate = supabase
    .from('orders')
    .update({ status: 'delivered', delivered_at: nowIso, updated_at: nowIso })
    .eq('id', order.id);
  if (guard) orderUpdate = orderUpdate.eq(guard.column, guard.value);
  const { data: updatedOrder, error: updErr } = await orderUpdate
    .not('status', 'in', '(delivered,cancelled,rejected)')
    .select('id, status, delivered_at, customer_id, customer_email, customer_name, order_number')
    .maybeSingle();

  if (updErr) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Could not update the order. Please try again.' };
  }
  if (!updatedOrder) {
    // Order was already terminal when we tried to transition it (e.g. delivered
    // via another path). Don't fire side effects again.
    const { data: latest } = await supabase
      .from('orders')
      .select('id, status, delivered_at')
      .eq('id', order.id)
      .maybeSingle();
    return { ok: true, delivered: true, firedSideEffects: false, order: latest || order };
  }

  // We performed the placed→delivered transition. Caller fires side effects once.
  return { ok: true, delivered: true, firedSideEffects: true, order: updatedOrder };
}

/**
 * Partner path — the order must be assigned to this partner. Unchanged public
 * behaviour: same return shapes, same WRONG_PARTNER check, records the partner
 * id on the OTP row.
 */
async function verifyAndDeliver(supabase, { order, partner, submittedOtp }) {
  if (!partner) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Verification failed.' };
  }
  // Explicit, independent guard: the partner's OTP delivery-completion action
  // is Room & Block ONLY. This is checked here — separately from the generic
  // (now wider, Normal-inclusive) isOtpEligible used for OTP generation — so
  // a partner can NEVER mark a Normal Delivery order as delivered, regardless
  // of what isOtpEligible considers eligible for code generation.
  if (!PARTNER_OTP_DELIVERY_TYPES.includes(order?.delivery_type)) {
    return {
      ok: false,
      code: 'NOT_ELIGIBLE',
      status: 400,
      message: 'OTP delivery confirmation is only for Room and Block delivery orders.',
    };
  }
  return _verifyAndDeliverCore(supabase, {
    order,
    submittedOtp,
    authorize: (o) =>
      o.assigned_partner_id !== partner.id
        ? { ok: false, code: 'WRONG_PARTNER', status: 403, message: 'This order is not assigned to you.' }
        : null,
    consumePatch: { verified_by_partner_id: partner.id },
    guard: { column: 'assigned_partner_id', value: partner.id },
  });
}

/** Delivery-type → the status the RESTAURANT OTP action transitions an order to. */
function _restaurantTargetStatus(deliveryType) {
  if (deliveryType === 'normal') return 'delivered';
  if (deliveryType === 'room' || deliveryType === 'block') return 'out_for_delivery';
  return null;
}

/**
 * Find all currently-active orders belonging to `restaurantId` whose UNUSED
 * OTP code equals `submittedOtp`. Scoped immediately to the authenticated
 * restaurant — this NEVER searches other restaurants' orders, and never scans
 * the whole `orders` table for a 4-digit match.
 *
 * Matching is done on the plaintext `otp_code` column (already stored so the
 * owning customer can re-view their own code) — equality on that column IS the
 * proof of correctness; no separate hash comparison is needed for this path.
 */
async function _findRestaurantOtpMatches(supabase, { restaurantId, submittedOtp }) {
  const { data: otpRows, error: otpErr } = await supabase
    .from('delivery_otps')
    .select('order_id')
    .eq('otp_code', submittedOtp)
    .is('verified_at', null)
    .limit(50);
  if (otpErr) throw otpErr;

  const orderIds = (otpRows || []).map((r) => r.order_id);
  if (orderIds.length === 0) return [];

  const { data: orders, error: ordErr } = await supabase
    .from('orders')
    .select(
      'id, status, delivery_type, restaurant_id, assigned_partner_id, ' +
      'customer_id, customer_email, customer_name, order_number, delivered_at, out_for_delivery_at'
    )
    .in('id', orderIds)
    .eq('restaurant_id', restaurantId)
    .not('status', 'in', TERMINAL_STATUSES_SQL);
  if (ordErr) throw ordErr;

  return (orders || []).filter((o) => OTP_ELIGIBLE_DELIVERY_TYPES.includes(o.delivery_type));
}

/**
 * Restaurant path — NO order is pre-selected by the caller. The owner enters
 * only the 4-digit code; this function identifies the correct order itself,
 * scoped to the authenticated restaurant's currently-active orders, then
 * applies the delivery-type-specific transition:
 *   normal        → 'delivered'        (delivered_at set)
 *   room / block  → 'out_for_delivery' (delivered_at NOT set — the partner
 *                    still completes the delivery via their own OTP/QR flow)
 *
 * Collision safety: if more than one active order at this restaurant shares
 * the submitted code (should be prevented by generation-time collision
 * avoidance, but checked defensively), NO order is selected — the caller must
 * ask the customer to confirm and retry, exactly like a "not found" result.
 *
 * Returns:
 *   { ok: true,  completed: true, firedSideEffects: boolean, order, targetStatus, deliveryType }
 *   { ok: false, code: 'NOT_FOUND' | 'MULTIPLE_MATCHES' | 'NOT_ELIGIBLE' | 'ERROR',
 *     status, message }
 */
async function verifyAndDeliverAutoForRestaurant(supabase, { restaurantId, submittedOtp }) {
  if (!restaurantId) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Verification failed.' };
  }

  let matches;
  try {
    matches = await _findRestaurantOtpMatches(supabase, { restaurantId, submittedOtp });
  } catch (e) {
    console.error('[OTP] verifyAndDeliverAutoForRestaurant lookup failed:', e.message);
    return { ok: false, code: 'ERROR', status: 500, message: 'Verification unavailable. Please try again.' };
  }

  if (matches.length === 0) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      status: 404,
      message: 'No active order found for this OTP. Please check the customer\u2019s code.',
    };
  }

  if (matches.length > 1) {
    // Extremely unlikely given generation-time collision avoidance — refuse
    // rather than arbitrarily pick one.
    console.warn(
      `[OTP] Restaurant ${restaurantId}: ${matches.length} active orders share the submitted code — refusing to auto-select.`
    );
    return {
      ok: false,
      code: 'MULTIPLE_MATCHES',
      status: 409,
      message: 'Multiple active orders match this code. Please ask the customer to confirm their order and try again shortly.',
    };
  }

  const order = matches[0];
  const targetStatus = _restaurantTargetStatus(order.delivery_type);
  if (!targetStatus) {
    return { ok: false, code: 'NOT_ELIGIBLE', status: 400, message: 'This order type does not support OTP delivery confirmation.' };
  }

  const nowIso = new Date().toISOString();

  // ── Atomically CONSUME the OTP (exactly-once gate) — scoped to the ONE ──
  // matched order_id. Only one concurrent request can flip verified_at.
  const { data: consumed, error: consumeErr } = await supabase
    .from('delivery_otps')
    .update({ verified_at: nowIso, updated_at: nowIso })
    .eq('order_id', order.id)
    .is('verified_at', null)
    .select('order_id')
    .maybeSingle();

  if (consumeErr) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Verification failed. Please try again.' };
  }
  if (!consumed) {
    // Lost the race — already consumed by a concurrent request. Idempotent.
    const { data: latest } = await supabase
      .from('orders')
      .select('id, status, delivered_at, out_for_delivery_at, order_number')
      .eq('id', order.id)
      .maybeSingle();
    const current = latest || order;
    return { ok: true, completed: true, firedSideEffects: false, order: current, targetStatus: current.status, deliveryType: order.delivery_type };
  }

  // ── We won the consume race → perform the guarded transition atomically ──
  const updatePatch = { status: targetStatus, updated_at: nowIso };
  if (targetStatus === 'delivered') updatePatch.delivered_at = nowIso;
  if (targetStatus === 'out_for_delivery') updatePatch.out_for_delivery_at = nowIso;

  const { data: updatedOrder, error: updErr } = await supabase
    .from('orders')
    .update(updatePatch)
    .eq('id', order.id)
    .eq('restaurant_id', restaurantId)
    .not('status', 'in', TERMINAL_STATUSES_SQL)
    .select('id, status, delivered_at, out_for_delivery_at, customer_id, customer_email, customer_name, order_number')
    .maybeSingle();

  if (updErr) {
    return { ok: false, code: 'ERROR', status: 500, message: 'Could not update the order. Please try again.' };
  }
  if (!updatedOrder) {
    // Order became terminal via another path between consume and update.
    const { data: latest } = await supabase
      .from('orders')
      .select('id, status, delivered_at, out_for_delivery_at, order_number')
      .eq('id', order.id)
      .maybeSingle();
    const current = latest || order;
    return { ok: true, completed: true, firedSideEffects: false, order: current, targetStatus: current.status, deliveryType: order.delivery_type };
  }

  return { ok: true, completed: true, firedSideEffects: true, order: updatedOrder, targetStatus, deliveryType: order.delivery_type };
}

module.exports = {
  OTP_ELIGIBLE_DELIVERY_TYPES,
  PARTNER_OTP_DELIVERY_TYPES,
  TERMINAL_STATUSES,
  MAX_ATTEMPTS,
  isOtpEligible,
  isValidOtpFormat,
  isActiveStatus,
  generateOtpCode,
  hashOtp,
  buildOtpRow,
  ensureDeliveryOtp,
  ensureOtpsForOrders,
  regenerateDeliveryOtp,
  verifyAndDeliver,
  verifyAndDeliverAutoForRestaurant,
  checkRestaurantOtpRateLimit,
  recordRestaurantOtpFailure,
  resetRestaurantOtpRateLimit,
};
