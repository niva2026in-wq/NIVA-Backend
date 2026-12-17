/**
 * Ad-hoc verification: proves the admin-configured platform fee flows, unchanged,
 * from a charge_config row → the shared pricing calculation → the exact integer
 * paise amount handed to Razorpay. Mirrors the create-order math:
 *   prepaidCharge = calculatePrepaidCharge(foodSubtotal, toPrepaidOpts(config))
 *   finalAmount   = foodSubtotal + roomFee + ... + prepaidCharge.platformFee
 *   razorpayPaise = Math.round(finalAmount * 100)
 *
 * Run: node scripts/verify-platform-fee-flow.js
 */
const pricing = require('../lib/pricing');
const pricingConfig = require('../lib/pricingConfig');

const FOOD_SUBTOTAL = 300; // ₹300 food, 3% prepaid percent = ₹9
const ROOM_FEE = 0;        // normal delivery

function run(adminPlatformFee) {
  // A charge_config row exactly as loadChargeConfig() would return it, with the
  // admin's platform_fee. Everything else mirrors DEFAULT_CHARGE_CONFIG.
  const config = { ...pricingConfig.DEFAULT_CHARGE_CONFIG, platform_fee: adminPlatformFee, platform_fee_enabled: true };
  const prepaid = pricing.calculatePrepaidCharge(FOOD_SUBTOTAL, pricingConfig.toPrepaidOpts(config));
  const finalAmount = FOOD_SUBTOTAL + ROOM_FEE + prepaid.percentAmount + prepaid.platformFee;
  const razorpayPaise = Math.round(finalAmount * 100);
  return { adminPlatformFee, platformFeeCharged: prepaid.platformFee, finalAmount, razorpayPaise };
}

console.log('Admin fee → platformFee used → final ₹ → Razorpay paise');
let allOk = true;
for (const fee of [0, 5, 9, 12, 20]) {
  const r = run(fee);
  const ok = r.platformFeeCharged === fee && r.razorpayPaise === Math.round((FOOD_SUBTOTAL + 9 + fee) * 100);
  allOk = allOk && ok;
  console.log(
    `  ₹${String(fee).padStart(2)}  →  ₹${String(r.platformFeeCharged).padStart(2)}  →  ₹${String(r.finalAmount).padStart(3)}  →  ${r.razorpayPaise} paise  ${ok ? 'OK' : 'FAIL'}`
  );
}
console.log(allOk ? '\nALL PASS: Razorpay paise tracks the admin platform fee exactly (no ₹9 pinning).'
                  : '\nFAILED: amount did not track the configured fee.');
process.exit(allOk ? 0 : 1);
