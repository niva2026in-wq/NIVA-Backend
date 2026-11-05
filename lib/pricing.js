/**
 * pricing.js — SINGLE SOURCE OF TRUTH for all NIVA financial calculations.
 *
 * Replaces the previously-duplicated inline formulas that existed in:
 *   - POST /api/payment/create-order        (NIVA Foods prepaid)
 *   - POST /api/orders/foods-cod-initiate    (NIVA Foods COD)
 *   - POST /api/orders/external-room-delivery (NIVA Deliveries, prepaid + COD)
 *
 * PRICING RULES (effective from this module's introduction — Nov 2026):
 *
 *   PREPAID orders (any order type):
 *     prepaidPercentCharge = round(applicableBase * 3%)
 *     platformFee          = ₹9 flat
 *     (A "Waive GST" coupon zeroes BOTH — unchanged semantics from the
 *      previous 2% GST waiver, now extended to the platform fee too.)
 *
 *   COD orders — NIVA Foods (preserves the existing ₹500 threshold tier):
 *     foodValue <= ₹500  → advance = ₹9 flat
 *     foodValue >  ₹500  → advance = round(foodValue * 4%)   [was 3%]
 *     ("Waive GST" coupon → flat ₹9 regardless of value, unchanged.)
 *     NO platform fee is ever added to a COD order.
 *
 *   COD orders — NIVA Deliveries (no pre-existing percentage charge existed
 *   for this flow; introduces a straight 4% with no ₹500 tiering):
 *     codPercentCharge = round(applicableBase * 4%)
 *     NO platform fee.
 *
 *   NIVA Foods Room Delivery charge (hostel-based, replaces the previous
 *   cart-quantity-tiered ₹15/20/30/55/59/69 structure):
 *     Saraswathi Hostel  → ₹29
 *     Brahmaputra Hostel → ₹29
 *     Every other hostel → ₹19
 *
 *   NIVA Deliveries charge (replaces the previous packet-count-tiered
 *   ₹15/20/30/55/59/69 structure):
 *     Every hostel → ₹29 flat, regardless of packet count.
 *
 * IMPORTANT — NOT part of this module (left untouched by design):
 *   - The legacy NIVA Deliveries "vendor cash-handling" fee (2% of the
 *     customer-declared parcel value, stored in `cod_tax`, applied only when
 *     vendorOrderType === 'cod') is a DIFFERENT, pre-existing business rule
 *     unrelated to how the customer pays NIVA for the delivery service
 *     itself. It is NOT touched by this module or by this pricing change.
 *   - Delivery-partner earning tiers (calculatePartnerEarning in index.js /
 *     roomDeliveryUtils.js) are NOT changed. Only the CUSTOMER-facing
 *     delivery charge for NIVA Deliveries becomes a flat ₹29.
 *
 * All percentage math is done in integer paise to avoid floating-point
 * rounding drift, then converted back to rupees.
 */

const PREPAID_PERCENT = 0.03; // 3% (was 2%)
const PREPAID_PLATFORM_FEE = 9; // ₹9 flat, prepaid only

const COD_PERCENT = 0.04; // 4% (was 3%)
const COD_FLAT_THRESHOLD_PAISE = 50000; // ₹500 — NIVA Foods COD tier boundary (unchanged)
const COD_FLAT_AMOUNT = 9; // ₹9 flat — NIVA Foods COD, order value <= ₹500 (unchanged)

const NIVA_FOODS_PREMIUM_HOSTEL_CHARGE = 29;
const NIVA_FOODS_STANDARD_HOSTEL_CHARGE = 19;
const NIVA_DELIVERIES_FLAT_CHARGE = 29;

// Hostel names that qualify for the premium ₹29 NIVA Foods room-delivery charge.
// Matched case-insensitively, trimmed, so "Saraswathi", "saraswathi hostel",
// " SARASWATHI " etc. all resolve the same way.
const PREMIUM_HOSTELS = ['saraswathi', 'brahmaputra'];

// Bump this whenever the pricing formulas change. Stored on every new order
// so historical orders (tagged with the previous version or 'legacy_v1') are
// never recalculated and revenue reports stay accurate for the period they
// were actually charged under.
const PRICING_VERSION = 'v2_2026_11_prepaid3_cod4';

/** Normalizes a hostel name for comparison: trim + lowercase. */
function normalizeHostelName(name) {
  return (name || '').toString().trim().toLowerCase();
}

/** True if the hostel name (after normalization) is Saraswathi or Brahmaputra. */
function isPremiumHostel(hostelName) {
  const normalized = normalizeHostelName(hostelName);
  // Match exact name or name containing the keyword (handles "Saraswathi Hostel",
  // "Brahmaputra (Boys)" etc. without accidentally matching unrelated hostels).
  return PREMIUM_HOSTELS.some((premium) => normalized === premium || normalized.includes(premium));
}

/**
 * NIVA Foods Room Delivery charge — hostel-based.
 * Saraswathi / Brahmaputra → ₹29. Every other hostel → ₹19.
 * @param {string} hostelName
 * @returns {number}
 */
function getNivaFoodsRoomDeliveryCharge(hostelName) {
  return isPremiumHostel(hostelName) ? NIVA_FOODS_PREMIUM_HOSTEL_CHARGE : NIVA_FOODS_STANDARD_HOSTEL_CHARGE;
}

/**
 * NIVA Deliveries charge — always flat ₹29, regardless of hostel or packet count.
 * Kept as a function (not a bare constant export) so every call site stays
 * consistent if this value is ever revisited.
 * @returns {number}
 */
function getNivaDeliveriesCharge() {
  return NIVA_DELIVERIES_FLAT_CHARGE;
}

/**
 * Prepaid charge: 3% of the applicable base + flat ₹9 platform fee.
 * Used by BOTH NIVA Foods prepaid and NIVA Deliveries prepaid.
 *
 * @param {number} baseAmount - the applicable order value the % is computed on
 *   (NIVA Foods: food subtotal after discount. NIVA Deliveries: the ₹29
 *    delivery charge itself — see module doc comment for why.)
 * @param {{ waiveGst?: boolean }} opts - waiveGst: a "Waive GST" coupon zeroes
 *   both the percent charge and the platform fee.
 * @returns {{ percentRate: number, percentAmount: number, platformFee: number, total: number }}
 */
function calculatePrepaidCharge(baseAmount, { waiveGst = false } = {}) {
  if (waiveGst) {
    return { percentRate: PREPAID_PERCENT, percentAmount: 0, platformFee: 0, total: 0 };
  }
  const baseNum = Number(baseAmount) || 0;
  const percentAmount = Math.round(baseNum * PREPAID_PERCENT);
  return {
    percentRate: PREPAID_PERCENT,
    percentAmount,
    platformFee: PREPAID_PLATFORM_FEE,
    total: percentAmount + PREPAID_PLATFORM_FEE,
  };
}

/**
 * NIVA Foods COD advance — preserves the existing ₹500 threshold tier.
 *   foodValue <= ₹500  → ₹9 flat
 *   foodValue >  ₹500  → 4% of foodValue (was 3%)
 *   waiveGst coupon    → ₹9 flat regardless of value (unchanged behavior)
 *
 * @param {number} foodValueRupees - the food order value ONLY (excludes delivery fee)
 * @param {{ waiveGst?: boolean }} opts
 * @returns {number} the COD advance amount in rupees
 */
function calculateFoodsCodAdvance(foodValueRupees, { waiveGst = false } = {}) {
  const basePaise = Math.round((Number(foodValueRupees) || 0) * 100);
  let advancePaise;
  if (waiveGst) {
    advancePaise = COD_FLAT_AMOUNT * 100;
  } else if (basePaise <= COD_FLAT_THRESHOLD_PAISE) {
    advancePaise = COD_FLAT_AMOUNT * 100;
  } else {
    advancePaise = Math.round(basePaise * COD_PERCENT);
  }
  return advancePaise / 100;
}

/**
 * Straight percent-only COD charge — no ₹500 tiering.
 * Used for NIVA Deliveries COD, which never had a percentage charge before
 * (its only prior "COD"-adjacent concept was the unrelated vendor-cash fee).
 *
 * @param {number} baseAmount - the applicable order value (NIVA Deliveries: the ₹29 delivery charge)
 * @returns {number} rupees
 */
function calculateCodPercentCharge(baseAmount) {
  const baseNum = Number(baseAmount) || 0;
  return Math.round(baseNum * COD_PERCENT);
}

module.exports = {
  PREPAID_PERCENT,
  PREPAID_PLATFORM_FEE,
  COD_PERCENT,
  COD_FLAT_AMOUNT,
  COD_FLAT_THRESHOLD_PAISE,
  NIVA_FOODS_PREMIUM_HOSTEL_CHARGE,
  NIVA_FOODS_STANDARD_HOSTEL_CHARGE,
  NIVA_DELIVERIES_FLAT_CHARGE,
  PREMIUM_HOSTELS,
  PRICING_VERSION,
  normalizeHostelName,
  isPremiumHostel,
  getNivaFoodsRoomDeliveryCharge,
  getNivaDeliveriesCharge,
  calculatePrepaidCharge,
  calculateFoodsCodAdvance,
  calculateCodPercentCharge,
};
