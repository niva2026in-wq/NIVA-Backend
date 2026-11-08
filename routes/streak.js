/**
 * Customer Streak Router — mounted at /api/streak
 *
 * Authenticated, scoped to req.user.id. The client can never pass a customer id;
 * progress and rewards are always computed server-side from the orders table.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken } = require('../middleware/auth');
const streak = require('../lib/streakService');

const router = express.Router();

router.use(authenticateToken);

/**
 * GET /api/streak
 * Active campaigns with this customer's progress + unlocked-coupon info.
 * Runs a sync first so progress and any newly-earned reward are current.
 */
router.get('/', async (req, res) => {
  try {
    const supabase = getSupabase();
    const campaigns = await streak.getCustomerStreakView(supabase, req.user.id);
    return res.json({ success: true, campaigns });
  } catch (err) {
    console.error('[STREAK] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load streak.' });
  }
});

/**
 * GET /api/streak/coupons
 * The customer's currently redeemable streak reward coupons (for the checkout
 * picker): unlocked, not expired, not yet redeemed.
 */
router.get('/coupons', async (req, res) => {
  try {
    const supabase = getSupabase();
    const coupons = await streak.getRedeemableCoupons(supabase, req.user.id);
    return res.json({ success: true, coupons });
  } catch (err) {
    console.error('[STREAK] GET /coupons error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load reward coupons.' });
  }
});

module.exports = router;
