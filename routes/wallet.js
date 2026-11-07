/**
 * Customer Wallet Router — mounted at /api/wallet
 *
 * Every endpoint is authenticated and scoped to the token's user id
 * (req.user.id). The client can NEVER pass a customer id, a balance, or a
 * reward amount that is trusted. All money math is server-side.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken } = require('../middleware/auth');
const wallet = require('../lib/walletService');

const router = express.Router();

router.use(authenticateToken);

/**
 * GET /api/wallet
 * Wallet summary: balance, spendable, totals, unlock status + progress.
 */
router.get('/', async (req, res) => {
  try {
    const supabase = getSupabase();
    const customerId = req.user.id;
    const summary = await wallet.getWalletSummary(supabase, customerId);
    return res.json({ success: true, wallet: summary });
  } catch (err) {
    console.error('[WALLET] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load wallet.' });
  }
});

/**
 * GET /api/wallet/transactions
 * Immutable ledger for the authenticated customer.
 */
router.get('/transactions', async (req, res) => {
  try {
    const supabase = getSupabase();
    const customerId = req.user.id;
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const transactions = await wallet.listTransactions(supabase, customerId, { limit });
    return res.json({ success: true, transactions });
  } catch (err) {
    console.error('[WALLET] GET /transactions error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load transactions.' });
  }
});

/**
 * GET /api/wallet/rewards
 * Syncs the customer's rewards (generates any missing cards for paid orders from
 * launch onward, credits delivered ones, voids cancelled ones), then returns
 * them. Pending cards never expose the amount.
 */
router.get('/rewards', async (req, res) => {
  try {
    const supabase = getSupabase();
    const customerId = req.user.id;
    await wallet.syncCustomerRewards(supabase, customerId);
    const rewards = await wallet.listRewards(supabase, customerId);
    return res.json({ success: true, rewards });
  } catch (err) {
    console.error('[WALLET] GET /rewards error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load rewards.' });
  }
});

/**
 * GET /api/wallet/rewards/by-order/:orderId
 * Ensure a scratch card exists for the just-placed order and return it, so the
 * order-success screen can show the card immediately. Ownership is enforced.
 */
router.get('/rewards/by-order/:orderId', async (req, res) => {
  try {
    const supabase = getSupabase();
    const customerId = req.user.id;
    const { orderId } = req.params;
    const reward = await wallet.ensureRewardForOrder(supabase, orderId, customerId);
    return res.json({ success: true, reward: reward || null });
  } catch (err) {
    console.error('[WALLET] GET /rewards/by-order error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load reward.' });
  }
});

/**
 * POST /api/wallet/rewards/:rewardId/claim
 * Reveal (scratch) a reward. Reveals the amount immediately; credits the wallet
 * only if the order is already delivered, otherwise the credit is deferred to
 * delivery. Voids if the order was cancelled/rejected. Atomic + idempotent.
 */
router.post('/rewards/:rewardId/claim', async (req, res) => {
  try {
    const supabase = getSupabase();
    const customerId = req.user.id;
    const { rewardId } = req.params;

    const result = await wallet.revealReward(supabase, customerId, rewardId);
    if (!result.ok) {
      if (result.notFound) {
        return res.status(404).json({ success: false, message: 'Reward not found.' });
      }
      return res.status(500).json({ success: false, message: 'Could not reveal reward. Please try again.' });
    }

    let message;
    if (result.void) {
      message = 'This reward is no longer available because the order was not completed.';
    } else if (result.amount > 0) {
      message = result.credited
        ? `You won ₹${result.amount}! Added to your wallet.`
        : `You won ₹${result.amount}! It will be added to your wallet once your order is delivered.`;
    } else {
      message = 'Better luck next time!';
    }

    return res.json({
      success: true,
      amount: result.amount,
      rewardStatus: result.rewardStatus,
      credited: result.credited,
      pendingDelivery: result.pendingDelivery,
      void: result.void,
      newBalance: result.newBalance,
      unlocked: result.unlocked,
      alreadyClaimed: result.already,
      isFirstOrder: result.isFirstOrder,
      message,
    });
  } catch (err) {
    console.error('[WALLET] POST /rewards/:id/claim error:', err.message);
    return res.status(500).json({ success: false, message: 'Could not reveal reward. Please try again.' });
  }
});

/**
 * POST /api/wallet/release-hold
 * Immediately free a wallet reservation when the customer abandons / fails the
 * Razorpay checkout. Best-effort — expired holds are also released lazily, so a
 * missed call never permanently locks the balance.
 * Body: { razorpayOrderId }
 */
router.post('/release-hold', async (req, res) => {
  try {
    const supabase = getSupabase();
    const customerId = req.user.id;
    const { razorpayOrderId } = req.body || {};
    if (!razorpayOrderId) {
      return res.status(400).json({ success: false, message: 'razorpayOrderId is required.' });
    }
    const released = await wallet.releaseHold(supabase, { razorpayOrderId, customerId });
    return res.json({ success: true, released });
  } catch (err) {
    console.error('[WALLET] POST /release-hold error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to release hold.' });
  }
});

module.exports = router;
