/**
 * Order Number Service
 *
 * Generates human-readable, race-safe order numbers such as:
 *   MN247   → Restaurant "Masala House" (M) + Normal Delivery (N) + seq 247
 *   MR102   → Restaurant "Masala House" (M) + Room  Delivery (R) + seq 102
 *   KN008   → Restaurant "Krishna Foods" (K) + Normal Delivery (N) + seq 8
 *   D045    → NIVA Deliveries (no restaurant)  + seq 45
 *
 * Uniqueness and race-safety are enforced by the PostgreSQL function
 * `next_order_number(prefix)` (see migrations/010_room_delivery_flow_and_order_ids.sql).
 *
 * If, for any reason, the RPC fails or the prefix cannot be derived, this
 * module returns `null`. Order creation must NOT be blocked by an order-number
 * generation failure — the underlying UUID is still authoritative.
 */

/**
 * Derive a single-letter prefix from a restaurant row.
 *
 * Preference order:
 *   1. restaurants.restaurant_code (if it's a non-empty string of length 1..4)
 *   2. First alphabetic character of restaurants.name (uppercased)
 *   3. `X` as a last-resort fallback
 *
 * The migration back-fills `restaurant_code` for every existing restaurant and
 * enforces uniqueness in DB, so collisions across restaurants are prevented at
 * the source. This function only guards against missing data.
 */
function deriveRestaurantPrefix(restaurantRow) {
  if (!restaurantRow) return null;

  const code = restaurantRow.restaurant_code;
  if (typeof code === 'string') {
    const trimmed = code.trim().toUpperCase();
    if (trimmed.length >= 1 && trimmed.length <= 4) return trimmed;
  }

  const name = typeof restaurantRow.name === 'string' ? restaurantRow.name : '';
  const cleaned = name.replace(/[^A-Za-z]/g, '');
  if (cleaned.length >= 1) return cleaned.charAt(0).toUpperCase();

  return 'X';
}

/**
 * Return the delivery-type single character used to compose the order number.
 *   - 'R' for room delivery
 *   - 'N' for normal delivery (default)
 */
function deliveryTypeChar(deliveryType) {
  return deliveryType === 'room' ? 'R' : 'N';
}

/**
 * Fetch the next sequential number for a given prefix, atomic across
 * concurrent order creations.
 */
async function fetchNextSequence(supabase, prefix) {
  if (!supabase || !prefix) return null;
  const { data, error } = await supabase.rpc('next_order_number', { p_prefix: prefix });
  if (error) {
    console.error('[orderNumberService] next_order_number RPC failed:', error.message);
    return null;
  }
  const n = Number(data);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/**
 * Generate a human-readable order number for a NIVA Foods order.
 *
 * @param {SupabaseClient} supabase
 * @param {Object} options
 * @param {Object|null} options.restaurant  restaurant row (id, name, restaurant_code)
 * @param {string} options.deliveryType    'room' | 'normal'
 * @returns {Promise<string|null>}  e.g. "MR247", or null if generation failed
 */
async function generateNivaFoodsOrderNumber(supabase, { restaurant, deliveryType }) {
  const restaurantPrefix = deriveRestaurantPrefix(restaurant);
  if (!restaurantPrefix) return null;
  const typeChar = deliveryTypeChar(deliveryType);
  const prefix = `${restaurantPrefix}${typeChar}`;
  const seq = await fetchNextSequence(supabase, prefix);
  if (seq == null) return null;
  return `${prefix}${String(seq).padStart(3, '0')}`;
}

/**
 * Generate a human-readable order number for NIVA Deliveries (external
 * platform / no restaurant). Uses the fixed prefix "D".
 */
async function generateNivaDeliveriesOrderNumber(supabase) {
  const seq = await fetchNextSequence(supabase, 'D');
  if (seq == null) return null;
  return `D${String(seq).padStart(3, '0')}`;
}

/**
 * Convenience: generate an order number for any order type given the resolved
 * restaurant record. When `restaurant` is null we treat it as NIVA Deliveries.
 */
async function generateOrderNumber(supabase, { restaurant, deliveryType }) {
  if (restaurant && (restaurant.id || restaurant.name || restaurant.restaurant_code)) {
    return generateNivaFoodsOrderNumber(supabase, { restaurant, deliveryType });
  }
  return generateNivaDeliveriesOrderNumber(supabase);
}

module.exports = {
  deriveRestaurantPrefix,
  deliveryTypeChar,
  generateOrderNumber,
  generateNivaFoodsOrderNumber,
  generateNivaDeliveriesOrderNumber,
};
