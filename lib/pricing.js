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
 *   NIVA Foods Room Delivery charge (quantity-based, replaces the previous
 *   hostel-based ₹19/₹29 split):
 *     ≤4 items in cart → ₹19
 *     >4 items in cart → ₹29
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
// Quantity threshold for NIVA Foods room delivery tier.
// ≤ this many items → standard ₹19 | > this many → premium ₹29
const NIVA_FOODS_QUANTITY_THRESHOLD = 4;

// Hostel names that qualify for the premium ₹29 NIVA Foods room-delivery charge.
// Matched case-insensitively, trimmed, so "Saraswathi", "saraswathi hostel",
// " SARASWATHI " etc. all resolve the same way.
const PREMIUM_HOSTELS = ['saraswathi', 'brahmaputra'];

// Bump this whenever the pricing formulas change. Stored on every new order
// so historical orders (tagged with the previous version or 'legacy_v1') are
// never recalculated and revenue reports stay accurate for the period they
// were actually charged under.
const PRICING_VERSION = 'v3_2026_11_room_qty4';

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
 * NIVA Foods Room Delivery charge — quantity-based.
 * ≤4 items in cart → ₹19 (standard). >4 items → ₹29 (premium).
 * (Previously hostel-based: Saraswathi/Brahmaputra → ₹29, others → ₹19.)
 * @param {number} itemCount  total items/packets in the server-verified cart
 * @returns {number}
 */
function getNivaFoodsRoomDeliveryCharge(itemCount) {
  const count = parseInt(itemCount, 10) || 0;
  return count <= NIVA_FOODS_QUANTITY_THRESHOLD
    ? NIVA_FOODS_STANDARD_HOSTEL_CHARGE   // ≤4 items → ₹19
    : NIVA_FOODS_PREMIUM_HOSTEL_CHARGE;   // >4 items → ₹29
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
function calculatePrepaidCharge(baseAmount, opts = {}) {
  // Config-aware: an admin charge_config row may override the percent rate, the
  // flat platform fee, or disable the platform fee entirely. When no override
  // is passed the module constants are used, so behaviour is identical to
  // before this became configurable (and all existing tests still hold).
  const {
    waiveGst = false,
    percent = PREPAID_PERCENT,
    platformFee = PREPAID_PLATFORM_FEE,
    platformFeeEnabled = true,
  } = opts;
  const effectiveFee = platformFeeEnabled ? (Number(platformFee) || 0) : 0;
  const rate = Number(percent);
  if (waiveGst) {
    return { percentRate: rate, percentAmount: 0, platformFee: 0, total: 0 };
  }
  const baseNum = Number(baseAmount) || 0;
  const percentAmount = Math.round(baseNum * rate);
  return {
    percentRate: rate,
    percentAmount,
    platformFee: effectiveFee,
    total: percentAmount + effectiveFee,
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
function calculateFoodsCodAdvance(foodValueRupees, opts = {}) {
  // Config-aware with constant fallbacks (see calculatePrepaidCharge note).
  const {
    waiveGst = false,
    percent = COD_PERCENT,
    flatAmount = COD_FLAT_AMOUNT,
    flatThresholdPaise = COD_FLAT_THRESHOLD_PAISE,
  } = opts;
  const basePaise = Math.round((Number(foodValueRupees) || 0) * 100);
  const flatPaise = Math.round((Number(flatAmount) || 0) * 100);
  let advancePaise;
  if (waiveGst) {
    advancePaise = flatPaise;
  } else if (basePaise <= Number(flatThresholdPaise)) {
    advancePaise = flatPaise;
  } else {
    advancePaise = Math.round(basePaise * Number(percent));
  }
  // When COD advance is enabled, the admin's configured flat amount is the
  // baseline NIVA intends to collect online. If the tier math produced ₹0 —
  // e.g. the percentage tier is 0%, or the threshold is ₹0 so every order is
  // pushed into the percentage tier — fall back to the flat amount so an
  // ENABLED advance always opens Razorpay for the configured amount instead of
  // silently collapsing to a free (directly-placed) order. This never lowers a
  // correctly-tiered positive advance; it only rescues a 0 result.
  if (advancePaise <= 0 && flatPaise > 0) {
    advancePaise = flatPaise;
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
function calculateCodPercentCharge(baseAmount, opts = {}) {
  const { percent = COD_PERCENT } = opts;
  const baseNum = Number(baseAmount) || 0;
  return Math.round(baseNum * Number(percent));
}

// ────────────────────────────────────────────────────────────────────────────
// BLOCK DELIVERY — NEW (Nov 2026)
// Pure, config-driven. Block rows come from the delivery_blocks table (loaded
// via lib/pricingConfig.js). The server ALWAYS computes the packet count from
// the verified cart items and the charge from the DB block row — a delivery
// charge or packet count supplied by the frontend is never trusted.
// ────────────────────────────────────────────────────────────────────────────

const BLOCK_DELIVERY_DEFAULT_THRESHOLD = 4;

/**
 * Total packet count for an order = sum of cart item quantities.
 *
 * If a product ever carries its own packet field (`packets`), it is reused;
 * otherwise each unit counts as one packet. Call sites pass the SERVER-verified
 * items, so the client can never spoof the count.
 *
 * @param {Array<{quantity:number, packets?:number}>} items
 * @returns {number} total packets (>= 0)
 */
function calculatePacketCount(items) {
  if (!Array.isArray(items)) return 0;
  return items.reduce((sum, it) => {
    const perItemPackets = Number(it && it.packets);
    const qty = parseInt(it && it.quantity, 10) || 0;
    const units = Number.isFinite(perItemPackets) && perItemPackets > 0 ? perItemPackets : qty;
    return sum + Math.max(units, 0);
  }, 0);
}

/**
 * Block Delivery charge for a given block and packet count.
 *   packets <= threshold → fee_upto
 *   packets >  threshold → fee_above
 *
 * @param {{fee_upto:number, fee_above:number, packet_threshold?:number}} block
 * @param {number} packetCount server-computed total packets
 * @returns {number} charge in rupees
 */
function calculateBlockDeliveryCharge(block, packetCount) {
  if (!block) return 0;
  const threshold = parseInt(block.packet_threshold, 10) || BLOCK_DELIVERY_DEFAULT_THRESHOLD;
  const feeUpto = Number(block.fee_upto) || 0;
  const feeAbove = Number(block.fee_above) || 0;
  const packets = parseInt(packetCount, 10) || 0;
  return packets > threshold ? feeAbove : feeUpto;
}

// ────────────────────────────────────────────────────────────────────────────
// CENTRALIZED MENU PRICE ADJUSTMENTS — NEW (Nov 2026)
// The effective (customer-facing) price is ALWAYS recomputed from the preserved
// base price, never from the current price, so the same adjustment can never be
// applied twice and prices never drift. Integer-paise math; clamped so a price
// can never go negative.
// ────────────────────────────────────────────────────────────────────────────

const ADJUSTMENT_TYPES = ['increase_fixed', 'decrease_fixed', 'increase_percent', 'decrease_percent'];

/**
 * Effective price for a base price under a single adjustment.
 * @param {number} basePrice preserved original price (rupees)
 * @param {{adjustmentType:string, amount:number}|null} adjustment
 * @returns {number} effective price in rupees (2dp), never negative
 */
function computeEffectivePrice(basePrice, adjustment) {
  const basePaise = Math.round((Number(basePrice) || 0) * 100);
  if (!adjustment || !ADJUSTMENT_TYPES.includes(adjustment.adjustmentType)) {
    return basePaise / 100;
  }
  const amount = Number(adjustment.amount) || 0;
  let resultPaise = basePaise;
  switch (adjustment.adjustmentType) {
    case 'increase_fixed':
      resultPaise = basePaise + Math.round(amount * 100);
      break;
    case 'decrease_fixed':
      resultPaise = basePaise - Math.round(amount * 100);
      break;
    case 'increase_percent':
      resultPaise = basePaise + Math.round((basePaise * amount) / 100);
      break;
    case 'decrease_percent':
      resultPaise = basePaise - Math.round((basePaise * amount) / 100);
      break;
    default:
      resultPaise = basePaise;
  }
  if (resultPaise < 0) resultPaise = 0; // never negative / invalid
  return resultPaise / 100;
}

// ────────────────────────────────────────────────────────────────────────────
// GST + HANDLING — NEW (Nov 2026), config-driven, default OFF
// Both return 0 when disabled, so until an admin enables them nothing appears
// in the checkout breakdown and no total changes.
// ────────────────────────────────────────────────────────────────────────────

/**
 * GST amount on a base value. `percent` is a FRACTION (0.05 = 5%).
 * @param {number} base rupees the GST applies to
 * @param {{enabled?:boolean, percent?:number}} gst
 * @returns {number} rupees (2dp), 0 when disabled
 */
function calculateGst(base, { enabled = false, percent = 0 } = {}) {
  if (!enabled || !percent) return 0;
  const basePaise = Math.round((Number(base) || 0) * 100);
  return Math.round(basePaise * Number(percent)) / 100;
}

/**
 * Flat handling charge; 0 when disabled.
 * @param {{enabled?:boolean, amount?:number}} handling
 * @returns {number} rupees, never negative
 */
function calculateHandlingCharge({ enabled = false, amount = 0 } = {}) {
  if (!enabled) return 0;
  return Math.max(Number(amount) || 0, 0);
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
  NIVA_FOODS_QUANTITY_THRESHOLD,
  PREMIUM_HOSTELS,
  PRICING_VERSION,
  normalizeHostelName,
  isPremiumHostel,
  getNivaFoodsRoomDeliveryCharge,
  getNivaDeliveriesCharge,
  calculatePrepaidCharge,
  calculateFoodsCodAdvance,
  calculateCodPercentCharge,
  // Block delivery
  BLOCK_DELIVERY_DEFAULT_THRESHOLD,
  calculatePacketCount,
  calculateBlockDeliveryCharge,
  // Menu price adjustments
  ADJUSTMENT_TYPES,
  computeEffectivePrice,
  // GST + handling
  calculateGst,
  calculateHandlingCharge,
};
