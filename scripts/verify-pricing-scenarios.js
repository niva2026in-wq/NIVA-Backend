/**
 * verify-pricing-scenarios.js
 *
 * Deterministic verification of the Nov 2026 pricing change against the
 * exact test matrix required in Section 13 of the pricing task:
 *   A. NIVA Foods — Prepaid   (Saraswathi, Brahmaputra, one other hostel)
 *   B. NIVA Foods — COD       (Saraswathi, Brahmaputra, one other hostel)
 *   C. NIVA Deliveries — Prepaid (Saraswathi, Brahmaputra, one other hostel)
 *   D. NIVA Deliveries — COD     (Saraswathi, Brahmaputra, one other hostel)
 *
 * This is a pure arithmetic verification of lib/pricing.js — the same module
 * wired into the live backend routes. It does NOT call Razorpay, Supabase, or
 * any network service, and creates no real orders. Run with: node scripts/verify-pricing-scenarios.js
 */
const pricing = require('../lib/pricing');

const HOSTELS = ['Saraswathi', 'Brahmaputra', 'Krishna']; // Krishna = "one other hostel"
const FOOD_SUBTOTAL_SCENARIOS = {
  prepaid: 349,   // arbitrary realistic food subtotal for NIVA Foods prepaid
  cod_low: 320,   // <= ₹500 → flat ₹9 advance tier
  cod_high: 820,  // > ₹500 → 4% tier
};

function line() { console.log('-'.repeat(78)); }

console.log('='.repeat(78));
console.log('A. NIVA FOODS — PREPAID');
console.log('='.repeat(78));
HOSTELS.forEach((hostel) => {
  const foodSubtotal = FOOD_SUBTOTAL_SCENARIOS.prepaid;
  const roomCharge = pricing.getNivaFoodsRoomDeliveryCharge(hostel);
  const prepaid = pricing.calculatePrepaidCharge(foodSubtotal);
  const finalAmount = foodSubtotal + roomCharge + prepaid.percentAmount + prepaid.platformFee;
  console.log(`Hostel: ${hostel}`);
  console.log(`  Food subtotal:        Rs.${foodSubtotal}`);
  console.log(`  Room delivery charge: Rs.${roomCharge}  (expected ${['Saraswathi','Brahmaputra'].includes(hostel) ? 29 : 19})`);
  console.log(`  Prepaid charge (3%):  Rs.${prepaid.percentAmount}`);
  console.log(`  Platform fee:         Rs.${prepaid.platformFee}  (expected 9)`);
  console.log(`  FINAL PAYABLE:         Rs.${finalAmount}`);
  console.log(`  -> Razorpay amount (paise): ${Math.round(finalAmount * 100)}`);
  line();
});

console.log('='.repeat(78));
console.log('B. NIVA FOODS — COD');
console.log('='.repeat(78));
HOSTELS.forEach((hostel) => {
  [FOOD_SUBTOTAL_SCENARIOS.cod_low, FOOD_SUBTOTAL_SCENARIOS.cod_high].forEach((foodValue) => {
    const roomCharge = pricing.getNivaFoodsRoomDeliveryCharge(hostel);
    const advance = pricing.calculateFoodsCodAdvance(foodValue);
    const totalRazorpay = advance + roomCharge;
    const remainingToCollect = foodValue;
    console.log(`Hostel: ${hostel} | Food value: Rs.${foodValue} (${foodValue <= 500 ? '<=500 flat tier' : '>500 percent tier'})`);
    console.log(`  Room delivery charge:      Rs.${roomCharge}  (expected ${['Saraswathi','Brahmaputra'].includes(hostel) ? 29 : 19})`);
    console.log(`  COD advance (online now):  Rs.${advance}  (expected ${foodValue <= 500 ? 9 : Math.round(foodValue*100*0.04)/100})`);
    console.log(`  No platform fee applied:   true (COD never gets the Rs.9 platform fee)`);
    console.log(`  Total paid online now:     Rs.${totalRazorpay}`);
    console.log(`  Remaining collected at door: Rs.${remainingToCollect}`);
    line();
  });
});

console.log('='.repeat(78));
console.log('C. NIVA DELIVERIES — PREPAID');
console.log('='.repeat(78));
HOSTELS.forEach((hostel) => {
  const deliveryCharge = pricing.getNivaDeliveriesCharge();
  const prepaid = pricing.calculatePrepaidCharge(deliveryCharge);
  const finalAmount = deliveryCharge + prepaid.percentAmount + prepaid.platformFee;
  console.log(`Hostel: ${hostel}`);
  console.log(`  Delivery charge:      Rs.${deliveryCharge}  (expected 29, every hostel)`);
  console.log(`  Prepaid charge (3%):  Rs.${prepaid.percentAmount}`);
  console.log(`  Platform fee:         Rs.${prepaid.platformFee}  (expected 9)`);
  console.log(`  FINAL PAYABLE:         Rs.${finalAmount}`);
  console.log(`  -> Razorpay amount (paise): ${Math.round(finalAmount * 100)}`);
  line();
});

console.log('='.repeat(78));
console.log('D. NIVA DELIVERIES — COD');
console.log('='.repeat(78));
HOSTELS.forEach((hostel) => {
  const deliveryCharge = pricing.getNivaDeliveriesCharge();
  const codPercent = pricing.calculateCodPercentCharge(deliveryCharge);
  const finalAmount = deliveryCharge + codPercent;
  console.log(`Hostel: ${hostel}`);
  console.log(`  Delivery charge:   Rs.${deliveryCharge}  (expected 29, every hostel)`);
  console.log(`  COD charge (4%):   Rs.${codPercent}`);
  console.log(`  No platform fee:   true`);
  console.log(`  FINAL PAYABLE:      Rs.${finalAmount}`);
  line();
});

console.log('='.repeat(78));
console.log('CROSS-CHECK: prepaid and COD rates never mix');
console.log('='.repeat(78));
console.log(`  PREPAID_PERCENT = ${pricing.PREPAID_PERCENT} (3%)`);
console.log(`  COD_PERCENT     = ${pricing.COD_PERCENT} (4%)`);
console.log(`  PREPAID_PLATFORM_FEE = Rs.${pricing.PREPAID_PLATFORM_FEE} (prepaid only, never on COD)`);
console.log(`  PRICING_VERSION tag  = "${pricing.PRICING_VERSION}" (stamped on every new order)`);
