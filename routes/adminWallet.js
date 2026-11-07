/**
 * Admin Wallet Router — mounted at /api/admin/wallet
 *
 * Read + configuration surface for the NIVA Wallet. All routes require the
 * admin role. Admins can view liability/credit/redemption totals, reward
 * distribution, per-customer balances, the ledger, and tune the subsequent
 * reward probabilities (₹0–₹3). Admins CANNOT set balances directly.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

router.use(authenticateToken, requireRole('admin'));

const toRupees = (paise) => Math.round(Number(paise) || 0) / 100;

/**
 * GET /api/admin/wallet/overview
 * Aggregate wallet metrics for the admin dashboard.
 */
router.get('/overview', async (req, res) => {
  try {
    const supabase = getSupabase();

    const { data: wallets, error: wErr } = await supabase
      .from('customer_wallets')
      .select('customer_id, balance_paise, total_earned_paise, total_spent_paise, unlocked_at');
    if (wErr) throw wErr;

    const walletRows = wallets || [];
    const totalLiabilityPaise = walletRows.reduce((s, w) => s + (Number(w.balance_paise) || 0), 0);
    const totalCreditedPaise = walletRows.reduce((s, w) => s + (Number(w.total_earned_paise) || 0), 0);
    const totalRedeemedPaise = walletRows.reduce((s, w) => s + (Number(w.total_spent_paise) || 0), 0);
    const customersWithBalance = walletRows.filter((w) => (Number(w.balance_paise) || 0) > 0).length;
    const unlockedCustomers = walletRows.filter((w) => !!w.unlocked_at).length;

    // Reward distribution (scratched rewards grouped by rupee amount).
    const { data: rewards, error: rErr } = await supabase
      .from('scratch_card_rewards')
      .select('amount_paise, status, is_first_order');
    if (rErr) throw rErr;

    const rewardRows = rewards || [];
    const distribution = {};
    let pendingCount = 0;
    let scratchedCount = 0;
    let firstOrderCount = 0;
    for (const r of rewardRows) {
      if (r.status === 'scratched') {
        scratchedCount += 1;
        const rupees = toRupees(r.amount_paise);
        distribution[rupees] = (distribution[rupees] || 0) + 1;
      } else {
        pendingCount += 1;
      }
      if (r.is_first_order) firstOrderCount += 1;
    }

    return res.json({
      success: true,
      overview: {
        totalWalletLiability: toRupees(totalLiabilityPaise),
        totalRewardsCredited: toRupees(totalCreditedPaise),
        totalWalletRedeemed: toRupees(totalRedeemedPaise),
        customersWithBalance,
        unlockedCustomers,
        totalWallets: walletRows.length,
        rewards: {
          total: rewardRows.length,
          scratched: scratchedCount,
          pending: pendingCount,
          firstOrder: firstOrderCount,
          distribution, // { "0": n, "1": n, ... , "5": n }
        },
      },
    });
  } catch (err) {
    console.error('[ADMIN-WALLET] GET /overview error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load wallet overview.' });
  }
});

/**
 * GET /api/admin/wallet/customers
 * Per-customer wallet balances, newest activity first.
 */
router.get('/customers', async (req, res) => {
  try {
    const supabase = getSupabase();
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);

    const { data: wallets, error } = await supabase
      .from('customer_wallets')
      .select('customer_id, balance_paise, total_earned_paise, total_spent_paise, unlocked_at, updated_at')
      .order('updated_at', { ascending: false })
      .limit(limit);
    if (error) throw error;

    const rows = wallets || [];
    const ids = rows.map((w) => w.customer_id);
    let nameById = {};
    if (ids.length) {
      const { data: customers } = await supabase
        .from('customers')
        .select('id, name, email, phone, college')
        .in('id', ids);
      (customers || []).forEach((c) => { nameById[c.id] = c; });
    }

    const result = rows.map((w) => ({
      customerId: w.customer_id,
      name: nameById[w.customer_id]?.name || null,
      email: nameById[w.customer_id]?.email || null,
      phone: nameById[w.customer_id]?.phone || null,
      college: nameById[w.customer_id]?.college || null,
      balance: toRupees(w.balance_paise),
      totalEarned: toRupees(w.total_earned_paise),
      totalSpent: toRupees(w.total_spent_paise),
      unlocked: !!w.unlocked_at,
      updatedAt: w.updated_at,
    }));

    return res.json({ success: true, customers: result });
  } catch (err) {
    console.error('[ADMIN-WALLET] GET /customers error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load customer wallets.' });
  }
});

/**
 * GET /api/admin/wallet/transactions
 * Recent ledger entries across all customers (paginated).
 */
router.get('/transactions', async (req, res) => {
  try {
    const supabase = getSupabase();
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const typeFilter = req.query.type; // optional CREDIT / DEBIT

    let query = supabase
      .from('wallet_transactions')
      .select('id, customer_id, order_id, reward_id, type, amount_paise, balance_after_paise, description, status, created_at')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (typeFilter === 'CREDIT' || typeFilter === 'DEBIT') {
      query = query.eq('type', typeFilter);
    }

    const { data, error } = await query;
    if (error) throw error;

    const transactions = (data || []).map((t) => ({
      id: t.id,
      customerId: t.customer_id,
      orderId: t.order_id,
      rewardId: t.reward_id,
      type: t.type,
      amount: toRupees(t.amount_paise),
      balanceAfter: toRupees(t.balance_after_paise),
      description: t.description,
      status: t.status,
      createdAt: t.created_at,
    }));

    return res.json({ success: true, transactions });
  } catch (err) {
    console.error('[ADMIN-WALLET] GET /transactions error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load transactions.' });
  }
});

/**
 * GET /api/admin/wallet/config
 * Current reward configuration (first-order set + subsequent weights).
 */
router.get('/config', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('wallet_reward_config')
      .select('*')
      .eq('id', 1)
      .maybeSingle();
    if (error) throw error;
    return res.json({
      success: true,
      config: data || {
        first_order_amounts: [4, 5, 6],
        subsequent_weights: { 0: 40, 1: 30, 2: 20, 3: 10 },
      },
    });
  } catch (err) {
    console.error('[ADMIN-WALLET] GET /config error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load config.' });
  }
});

/**
 * PUT /api/admin/wallet/config
 * Update ONLY the subsequent reward weights (₹0–₹3). The first-order range
 * (₹4–₹6) is fixed and cannot be changed. Weights are validated server-side.
 * Body: { subsequentWeights: { "0": n, "1": n, "2": n, "3": n } }
 */
router.put('/config', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { subsequentWeights } = req.body || {};

    if (!subsequentWeights || typeof subsequentWeights !== 'object') {
      return res.status(400).json({ success: false, message: 'subsequentWeights object is required.' });
    }

    // Validate: only keys 0..3, non-negative integers, at least one > 0.
    const allowedKeys = ['0', '1', '2', '3'];
    const normalized = {};
    let total = 0;
    for (const key of Object.keys(subsequentWeights)) {
      if (!allowedKeys.includes(String(key))) {
        return res.status(400).json({
          success: false,
          message: `Invalid reward amount "${key}". Subsequent rewards must be ₹0–₹3 only.`,
        });
      }
    }
    for (const key of allowedKeys) {
      const raw = subsequentWeights[key];
      const val = raw == null ? 0 : Number(raw);
      if (!Number.isFinite(val) || val < 0 || !Number.isInteger(val)) {
        return res.status(400).json({
          success: false,
          message: `Weight for ₹${key} must be a non-negative integer.`,
        });
      }
      normalized[key] = val;
      total += val;
    }
    if (total <= 0) {
      return res.status(400).json({ success: false, message: 'At least one reward weight must be greater than 0.' });
    }

    const { data, error } = await supabase
      .from('wallet_reward_config')
      .update({
        subsequent_weights: normalized,
        updated_at: new Date().toISOString(),
        updated_by: req.user.id,
      })
      .eq('id', 1)
      .select()
      .single();
    if (error) throw error;

    return res.json({ success: true, config: data, message: 'Reward probabilities updated.' });
  } catch (err) {
    console.error('[ADMIN-WALLET] PUT /config error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to update config.' });
  }
});

module.exports = router;
