/**
 * pricingConfig.js — loads DB-driven pricing configuration (charge_config +
 * delivery_blocks) for the centralized Admin Price Controller, with a short
 * in-memory cache and a hard fallback to lib/pricing.js constants.
 *
 * DESIGN PRINCIPLES
 *   • lib/pricing.js stays the single source of truth for the FORMULAS. This
 *     module only supplies the NUMBERS (from the DB) that those formulas use.
 *   • Resilient by default: if the charge_config / delivery_blocks tables do
 *     not exist yet (migration 023 not run) or any read fails, every loader
 *     returns the exact constants the app uses today, so checkout NEVER breaks.
 *   • The backend always resolves the college + config + block server-side; the
 *     frontend is never trusted for any amount.
 */
const { getSupabase } = require('./supabase');
const pricing = require('./pricing');

// Deterministic id of the seeded SRM University AP campus (see migration 023).
const DEFAULT_COLLEGE_ID = '00000000-0000-0000-0000-0000000000a1';

// Defaults mirror the lib/pricing.js constants exactly. version:0 flags "not
// sourced from DB" so an order snapshot can record that defaults were used.
const DEFAULT_CHARGE_CONFIG = Object.freeze({
  college_id: DEFAULT_COLLEGE_ID,
  prepaid_percent: pricing.PREPAID_PERCENT,
  platform_fee: pricing.PREPAID_PLATFORM_FEE,
  platform_fee_enabled: true,
  cod_percent: pricing.COD_PERCENT,
  cod_flat_amount: pricing.COD_FLAT_AMOUNT,
  cod_flat_threshold: pricing.COD_FLAT_THRESHOLD_PAISE / 100, // rupees
  gst_enabled: false,
  gst_percent: 0,
  gst_applies_to: 'food_subtotal',
  handling_enabled: false,
  handling_amount: 0,
  compare_markup_amount: 0,
  // ── Delivery fee fields (migration 035) ───────────────────────────────────
  normal_delivery_fee: 0,
  room_delivery_fee_standard: pricing.NIVA_FOODS_STANDARD_HOSTEL_CHARGE, // 19
  room_delivery_fee_premium:  pricing.NIVA_FOODS_PREMIUM_HOSTEL_CHARGE,  // 29
  cod_advance_enabled: true,
  // Reference/list amounts for FREE strikethrough display
  platform_fee_ref:        pricing.PREPAID_PLATFORM_FEE, // 9
  cod_advance_ref:         pricing.COD_FLAT_AMOUNT,       // 9
  normal_delivery_fee_ref: 0,
  room_delivery_fee_ref:   pricing.NIVA_FOODS_PREMIUM_HOSTEL_CHARGE, // 29
  // ── Per-college Room Delivery flag (migration 040) ─────────────────────────
  room_delivery_enabled: true,
  version: 0,
});

const TTL_MS = 5 * 1000; // 5 seconds — short enough that admin changes are live within one order attempt
const _configCache = new Map();   // collegeId -> { value, at }
const _blocksCache = new Map();   // collegeId -> { value, at }
const _collegeCache = new Map();  // restaurantId -> { value, at }

function _fresh(entry) {
  return entry && Date.now() - entry.at < TTL_MS;
}

function invalidateCache() {
  _configCache.clear();
  _blocksCache.clear();
  _collegeCache.clear();
}

function num(v, d = 0) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
}

/**
 * Resolve the college_id for a restaurant. Falls back to the default SRM campus
 * when the column/row is missing, so single-campus installs keep working.
 */
async function getCollegeIdForRestaurant(restaurantId) {
  if (!restaurantId) return DEFAULT_COLLEGE_ID;
  const cached = _collegeCache.get(restaurantId);
  if (_fresh(cached)) return cached.value;
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('restaurants')
      .select('college_id')
      .eq('id', restaurantId)
      .maybeSingle();
    const collegeId = (!error && data && data.college_id) ? data.college_id : DEFAULT_COLLEGE_ID;
    _collegeCache.set(restaurantId, { value: collegeId, at: Date.now() });
    return collegeId;
  } catch {
    return DEFAULT_COLLEGE_ID;
  }
}

/**
 * Load the charge_config row for a college. Returns normalized numbers; on any
 * error / missing row returns DEFAULT_CHARGE_CONFIG (today's constants).
 */
async function loadChargeConfig(collegeId) {
  const key = collegeId || DEFAULT_COLLEGE_ID;
  const cached = _configCache.get(key);
  if (_fresh(cached)) return cached.value;

  let config = { ...DEFAULT_CHARGE_CONFIG, college_id: key };
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('charge_config')
      .select('*')
      .eq('college_id', key)
      .maybeSingle();
    if (!error && data) {
      config = {
        college_id: key,
        prepaid_percent: num(data.prepaid_percent, DEFAULT_CHARGE_CONFIG.prepaid_percent),
        platform_fee: num(data.platform_fee, DEFAULT_CHARGE_CONFIG.platform_fee),
        platform_fee_enabled: data.platform_fee_enabled !== false,
        cod_percent: num(data.cod_percent, DEFAULT_CHARGE_CONFIG.cod_percent),
        cod_flat_amount: num(data.cod_flat_amount, DEFAULT_CHARGE_CONFIG.cod_flat_amount),
        cod_flat_threshold: num(data.cod_flat_threshold, DEFAULT_CHARGE_CONFIG.cod_flat_threshold),
        gst_enabled: data.gst_enabled === true,
        gst_percent: num(data.gst_percent, 0),
        gst_applies_to: data.gst_applies_to || 'food_subtotal',
        handling_enabled: data.handling_enabled === true,
        handling_amount: num(data.handling_amount, 0),
        compare_markup_amount: num(data.compare_markup_amount, 0),
        // ── Delivery fee fields (migration 035) ───────────────────────────
        normal_delivery_fee:        num(data.normal_delivery_fee,        DEFAULT_CHARGE_CONFIG.normal_delivery_fee),
        room_delivery_fee_standard: num(data.room_delivery_fee_standard, DEFAULT_CHARGE_CONFIG.room_delivery_fee_standard),
        room_delivery_fee_premium:  num(data.room_delivery_fee_premium,  DEFAULT_CHARGE_CONFIG.room_delivery_fee_premium),
        cod_advance_enabled:        data.cod_advance_enabled !== false, // default true
        // Reference/list amounts for FREE strikethrough display
        platform_fee_ref:        num(data.platform_fee_ref,        DEFAULT_CHARGE_CONFIG.platform_fee_ref),
        cod_advance_ref:         num(data.cod_advance_ref,         DEFAULT_CHARGE_CONFIG.cod_advance_ref),
        normal_delivery_fee_ref: num(data.normal_delivery_fee_ref, DEFAULT_CHARGE_CONFIG.normal_delivery_fee_ref),
        room_delivery_fee_ref:   num(data.room_delivery_fee_ref,   DEFAULT_CHARGE_CONFIG.room_delivery_fee_ref),
        // ── Per-college Room Delivery flag (migration 040) ───────────────────
        room_delivery_enabled: data.room_delivery_enabled !== false, // default true
        version: parseInt(data.version, 10) || 1,
      };
    }
  } catch {
    // table missing / query failed → keep defaults
  }
  _configCache.set(key, { value: config, at: Date.now() });
  return config;
}

/** Load all ACTIVE blocks for a college (customer-facing list). [] on error. */
async function loadActiveBlocks(collegeId) {
  const key = collegeId || DEFAULT_COLLEGE_ID;
  const cached = _blocksCache.get(key);
  if (_fresh(cached)) return cached.value;

  let blocks = [];
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('delivery_blocks')
      .select('id, name, fee_upto, fee_above, packet_threshold, is_active, sort_order')
      .eq('college_id', key)
      .eq('is_active', true)
      .order('sort_order', { ascending: true });
    if (!error && Array.isArray(data)) {
      blocks = data.map((b) => ({
        id: b.id,
        name: b.name,
        fee_upto: num(b.fee_upto),
        fee_above: num(b.fee_above),
        packet_threshold: parseInt(b.packet_threshold, 10) || pricing.BLOCK_DELIVERY_DEFAULT_THRESHOLD,
        sort_order: b.sort_order,
      }));
    }
  } catch {
    blocks = [];
  }
  _blocksCache.set(key, { value: blocks, at: Date.now() });
  return blocks;
}

/**
 * Resolve a single ACTIVE block by name within a college (case-insensitive).
 * Returns the block row or null. Used server-side at checkout to price a block
 * delivery from trusted DB values, never from the client.
 */
async function loadBlockByName(collegeId, name) {
  if (!name) return null;
  const blocks = await loadActiveBlocks(collegeId);
  const target = String(name).trim().toLowerCase();
  return blocks.find((b) => String(b.name).trim().toLowerCase() === target) || null;
}

/** Build the opts object for pricing.calculatePrepaidCharge from a config row. */
function toPrepaidOpts(config, { waiveGst = false } = {}) {
  return {
    waiveGst,
    percent: config.prepaid_percent,
    platformFee: config.platform_fee,
    platformFeeEnabled: config.platform_fee_enabled,
  };
}

/** Build the opts object for pricing.calculateFoodsCodAdvance from a config row. */
function toCodOpts(config, { waiveGst = false } = {}) {
  return {
    waiveGst,
    percent: config.cod_percent,
    flatAmount: config.cod_flat_amount,
    flatThresholdPaise: Math.round(num(config.cod_flat_threshold) * 100),
  };
}

module.exports = {
  DEFAULT_COLLEGE_ID,
  DEFAULT_CHARGE_CONFIG,
  invalidateCache,
  getCollegeIdForRestaurant,
  loadChargeConfig,
  loadActiveBlocks,
  loadBlockByName,
  toPrepaidOpts,
  toCodOpts,
};
