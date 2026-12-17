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

// ════════════════════════════════════════════════════════════════════════════
// Per-college PROMOTIONAL reward config (migration 040)
// ════════════════════════════════════════════════════════════════════════════
// Core wallet rules stay global. These optional overrides re-weight the reward
// AMOUNTS for a specific college, within the same fixed, safe ranges
// (first-order ₹4–₹6, subsequent ₹0–₹3). Absence of a row → the college uses
// the global config, so nothing changes until an admin opts a college in.

const ALLOWED_FIRST = [4, 5, 6];
const ALLOWED_SUBSEQUENT = ['0', '1', '2', '3'];
const COLLEGE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateFirstOrderAmounts(arr) {
  if (arr === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(arr) || arr.length === 0) {
    return { ok: false, message: 'First-order amounts must be a non-empty selection of ₹4, ₹5, ₹6.' };
  }
  const cleaned = [];
  for (const a of arr) {
    const n = parseInt(a, 10);
    if (!ALLOWED_FIRST.includes(n)) return { ok: false, message: 'First-order amounts must be ₹4, ₹5 or ₹6 only.' };
    if (!cleaned.includes(n)) cleaned.push(n);
  }
  return { ok: true, value: cleaned };
}

function validateSubsequentWeights(obj) {
  if (obj === undefined) return { ok: true, value: undefined };
  if (!obj || typeof obj !== 'object') return { ok: false, message: 'subsequentWeights must be an object.' };
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_SUBSEQUENT.includes(String(key))) {
      return { ok: false, message: `Invalid reward amount "${key}". Subsequent rewards must be ₹0–₹3 only.` };
    }
  }
  const normalized = {};
  let total = 0;
  for (const key of ALLOWED_SUBSEQUENT) {
    const raw = obj[key];
    const val = raw == null ? 0 : Number(raw);
    if (!Number.isFinite(val) || val < 0 || !Number.isInteger(val)) {
      return { ok: false, message: `Weight for ₹${key} must be a non-negative integer.` };
    }
    normalized[key] = val;
    total += val;
  }
  if (total <= 0) return { ok: false, message: 'At least one subsequent weight must be greater than 0.' };
  return { ok: true, value: normalized };
}

/**
 * GET /api/admin/wallet/config/colleges
 * Global config + every active college with its override (or null = uses global).
 */
router.get('/config/colleges', async (req, res) => {
  try {
    const supabase = getSupabase();
    const [globalRes, collegesRes, overridesRes] = await Promise.all([
      supabase.from('wallet_reward_config').select('*').eq('id', 1).maybeSingle(),
      supabase.from('colleges').select('id, name').eq('is_active', true).order('name', { ascending: true }),
      supabase.from('wallet_reward_config_college').select('*'),
    ]);
    const overrideById = {};
    (overridesRes.data || []).forEach((o) => { overrideById[o.college_id] = o; });
    const colleges = (collegesRes.data || []).map((c) => ({
      collegeId: c.id,
      name: c.name,
      override: overrideById[c.id] ? {
        firstOrderAmounts: overrideById[c.id].first_order_amounts,
        subsequentWeights: overrideById[c.id].subsequent_weights,
        isActive: overrideById[c.id].is_active,
        updatedAt: overrideById[c.id].updated_at,
      } : null,
    }));
    return res.json({
      success: true,
      globalConfig: globalRes.data || { first_order_amounts: [4, 5, 6], subsequent_weights: { 0: 40, 1: 30, 2: 20, 3: 10 } },
      colleges,
    });
  } catch (err) {
    console.error('[ADMIN-WALLET] GET /config/colleges error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load per-college config.' });
  }
});

/**
 * PUT /api/admin/wallet/config/college/:collegeId
 * Upsert a college's promotional override. Body:
 *   { firstOrderAmounts?: number[4..6], subsequentWeights?: {0..3}, isActive?: bool }
 */
router.put('/config/college/:collegeId', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { collegeId } = req.params;
    if (!COLLEGE_UUID_RE.test(collegeId)) {
      return res.status(400).json({ success: false, message: 'Invalid college id.' });
    }

    const { data: college } = await supabase
      .from('colleges').select('id, is_active').eq('id', collegeId).maybeSingle();
    if (!college) return res.status(404).json({ success: false, message: 'College not found.' });

    const { firstOrderAmounts, subsequentWeights, isActive } = req.body || {};
    const f = validateFirstOrderAmounts(firstOrderAmounts);
    if (!f.ok) return res.status(400).json({ success: false, message: f.message });
    const s = validateSubsequentWeights(subsequentWeights);
    if (!s.ok) return res.status(400).json({ success: false, message: s.message });

    const row = {
      college_id: collegeId,
      is_active: typeof isActive === 'boolean' ? isActive : true,
      updated_at: new Date().toISOString(),
      updated_by: req.user.id,
    };
    if (f.value !== undefined) row.first_order_amounts = f.value;
    if (s.value !== undefined) row.subsequent_weights = s.value;

    const { data, error } = await supabase
      .from('wallet_reward_config_college')
      .upsert([row], { onConflict: 'college_id' })
      .select()
      .single();
    if (error) throw error;

    return res.json({ success: true, config: data, message: 'Per-college reward config saved.' });
  } catch (err) {
    console.error('[ADMIN-WALLET] PUT /config/college error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to save per-college config.' });
  }
});

/**
 * DELETE /api/admin/wallet/config/college/:collegeId
 * Remove the override so the college reverts to the global reward config.
 */
router.delete('/config/college/:collegeId', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { collegeId } = req.params;
    if (!COLLEGE_UUID_RE.test(collegeId)) {
      return res.status(400).json({ success: false, message: 'Invalid college id.' });
    }
    const { error } = await supabase
      .from('wallet_reward_config_college').delete().eq('college_id', collegeId);
    if (error) throw error;
    return res.json({ success: true, message: 'Reverted to the global reward config.' });
  } catch (err) {
    console.error('[ADMIN-WALLET] DELETE /config/college error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to remove per-college config.' });
  }
});

module.exports = router;
