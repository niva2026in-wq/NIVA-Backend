/**
 * NIVA Wallet + Scratch Card service.
 *
 * Central, backend-authoritative logic for the promotional wallet:
 *   - scratch-card generation at order placement (one permanent reward per order)
 *   - reveal via reveal_scratch_reward RPC (shows amount; credits only once the
 *     order is delivered, voids if cancelled/rejected) + reconcile_customer_rewards
 *   - checkout redemption via reserve → settle (hold) so a failed/abandoned
 *     payment never permanently deducts, and concurrent checkouts can't double
 *     spend the same balance
 *   - balance / ledger reads
 *
 * MONEY: everything here is INTEGER PAISE. Rupee conversion happens only at the
 * HTTP / order boundary. ₹10 unlock threshold = 1000 paise.
 *
 * SAFETY: every function is defensive — if migration 021 has not been applied
 * (tables / RPCs missing) the wallet silently behaves as "empty / unavailable"
 * and NEVER throws into the ordering or payment flow.
 */

const REWARD_THRESHOLD_PAISE = 1000; // ₹10 sticky unlock
const FIRST_ORDER_AMOUNTS = [4, 5, 6]; // enforced range, not admin-editable
const SUBSEQUENT_AMOUNTS = [0, 1, 2, 3]; // enforced range for subsequent rewards

function rupeesToPaise(rupees) {
  return Math.round((Number(rupees) || 0) * 100);
}
function paiseToRupees(paise) {
  return Math.round(Number(paise) || 0) / 100;
}

/** True when a Supabase error means the wallet tables/RPCs are not installed. */
function isMissingSchema(error) {
  if (!error) return false;
  const code = error.code || '';
  const msg = (error.message || '').toLowerCase();
  // 42P01 undefined_table, 42883 undefined_function, PGRST202 missing RPC
  return (
    code === '42P01' ||
    code === '42883' ||
    code === 'PGRST202' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the function') ||
    msg.includes('schema cache')
  );
}

/** Ensure a wallet row exists for the customer. Returns the row or null. */
async function getOrCreateWallet(supabase, customerId) {
  if (!customerId) return null;
  try {
    const { data: existing, error } = await supabase
      .from('customer_wallets')
      .select('*')
      .eq('customer_id', customerId)
      .maybeSingle();
    if (error && !isMissingSchema(error)) throw error;
    if (existing) return existing;
    if (error && isMissingSchema(error)) return null;

    const { data: created, error: insErr } = await supabase
      .from('customer_wallets')
      .insert([{ customer_id: customerId }])
      .select()
      .single();
    if (insErr) {
      if (insErr.code === '23505') {
        const { data: again } = await supabase
          .from('customer_wallets')
          .select('*')
          .eq('customer_id', customerId)
          .maybeSingle();
        return again || null;
      }
      if (isMissingSchema(insErr)) return null;
      throw insErr;
    }
    return created;
  } catch (e) {
    if (isMissingSchema(e)) return null;
    console.warn('[WALLET] getOrCreateWallet failed:', e.message);
    return null;
  }
}

/** Sum of the customer's active, non-expired holds (paise). */
async function sumActiveHolds(supabase, customerId) {
  try {
    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from('wallet_holds')
      .select('amount_paise')
      .eq('customer_id', customerId)
      .eq('status', 'active')
      .gt('expires_at', nowIso);
    if (error) {
      if (isMissingSchema(error)) return 0;
      throw error;
    }
    return (data || []).reduce((s, h) => s + (Number(h.amount_paise) || 0), 0);
  } catch (e) {
    console.warn('[WALLET] sumActiveHolds failed:', e.message);
    return 0;
  }
}

/** Release any expired holds for this customer (lazy, no cron needed). */
async function releaseExpiredHolds(supabase, customerId) {
  try {
    const { error } = await supabase.rpc('wallet_release_expired_holds', {
      p_customer_id: customerId,
    });
    if (error && !isMissingSchema(error)) {
      console.warn('[WALLET] release expired holds failed:', error.message);
    }
  } catch (e) {
    console.warn('[WALLET] release expired holds error:', e.message);
  }
}

/**
 * Full wallet summary for the customer (balances in paise + rupees, unlock
 * status, progress toward ₹10, how much is redeemable right now).
 */
async function getWalletSummary(supabase, customerId) {
  const empty = {
    exists: false,
    balancePaise: 0,
    balance: 0,
    spendablePaise: 0,
    spendable: 0,
    totalEarnedPaise: 0,
    totalEarned: 0,
    totalSpentPaise: 0,
    totalSpent: 0,
    unlocked: false,
    unlockThresholdPaise: REWARD_THRESHOLD_PAISE,
    unlockThreshold: paiseToRupees(REWARD_THRESHOLD_PAISE),
    progressPaise: 0,
    remainingToUnlockPaise: REWARD_THRESHOLD_PAISE,
    remainingToUnlock: paiseToRupees(REWARD_THRESHOLD_PAISE),
  };
  if (!customerId) return empty;

  await releaseExpiredHolds(supabase, customerId);
  // Settle any revealed rewards whose order is now delivered (and void cancelled
  // ones) BEFORE reading the balance, so the summary reflects the latest credits.
  await reconcileRewards(supabase, customerId);
  const wallet = await getOrCreateWallet(supabase, customerId);
  if (!wallet) return empty;

  const activeHolds = await sumActiveHolds(supabase, customerId);
  const balancePaise = Number(wallet.balance_paise) || 0;
  const spendablePaise = Math.max(balancePaise - activeHolds, 0);
  const totalEarnedPaise = Number(wallet.total_earned_paise) || 0;
  const unlocked = !!wallet.unlocked_at;
  const progressPaise = Math.min(totalEarnedPaise, REWARD_THRESHOLD_PAISE);

  return {
    exists: true,
    balancePaise,
    balance: paiseToRupees(balancePaise),
    spendablePaise,
    spendable: paiseToRupees(spendablePaise),
    totalEarnedPaise,
    totalEarned: paiseToRupees(totalEarnedPaise),
    totalSpentPaise: Number(wallet.total_spent_paise) || 0,
    totalSpent: paiseToRupees(Number(wallet.total_spent_paise) || 0),
    unlocked,
    unlockThresholdPaise: REWARD_THRESHOLD_PAISE,
    unlockThreshold: paiseToRupees(REWARD_THRESHOLD_PAISE),
    progressPaise,
    remainingToUnlockPaise: unlocked ? 0 : Math.max(REWARD_THRESHOLD_PAISE - totalEarnedPaise, 0),
    remainingToUnlock: unlocked ? 0 : paiseToRupees(Math.max(REWARD_THRESHOLD_PAISE - totalEarnedPaise, 0)),
    unlockedAt: wallet.unlocked_at || null,
  };
}

// ── Reward amount selection ────────────────────────────────────────────────

function pickFirstOrderAmount(amounts) {
  const list = (Array.isArray(amounts) && amounts.length ? amounts : FIRST_ORDER_AMOUNTS)
    .map((n) => parseInt(n, 10))
    .filter((n) => FIRST_ORDER_AMOUNTS.includes(n)); // clamp to ₹4–₹6
  const safe = list.length ? list : FIRST_ORDER_AMOUNTS;
  return safe[Math.floor(Math.random() * safe.length)];
}

function pickSubsequentAmount(weights) {
  // Normalize weights to the allowed 0..3 keys, non-negative integers.
  const w = {};
  let total = 0;
  for (const amt of SUBSEQUENT_AMOUNTS) {
    const raw = weights && weights[String(amt)] != null ? Number(weights[String(amt)]) : 0;
    const val = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    w[amt] = val;
    total += val;
  }
  if (total <= 0) {
    // Fallback to the shipped default distribution.
    const def = { 0: 40, 1: 30, 2: 20, 3: 10 };
    return pickSubsequentAmount(def);
  }
  let r = Math.random() * total;
  for (const amt of SUBSEQUENT_AMOUNTS) {
    r -= w[amt];
    if (r < 0) return amt;
  }
  return 0;
}

/** Read the (singleton) reward config, with safe defaults. */
async function getRewardConfig(supabase) {
  const fallback = {
    first_order_amounts: FIRST_ORDER_AMOUNTS,
    subsequent_weights: { 0: 40, 1: 30, 2: 20, 3: 10 },
    // If the config/schema is missing, use "now" so no historical order qualifies.
    rewards_start_at: new Date().toISOString(),
  };
  try {
    const { data, error } = await supabase
      .from('wallet_reward_config')
      .select('*')
      .eq('id', 1)
      .maybeSingle();
    if (error) {
      if (isMissingSchema(error)) return fallback;
      throw error;
    }
    return data || fallback;
  } catch (e) {
    console.warn('[WALLET] getRewardConfig failed:', e.message);
    return fallback;
  }
}

/**
 * Reward config resolved for a SPECIFIC college (migration 040).
 *
 * Core wallet rules stay global (the ₹4–₹6 / ₹0–₹3 ranges, the ₹10 unlock, and
 * the global launch cutoff `rewards_start_at` all come from the global config).
 * ONLY the promotional amounts/weights may be overridden per college, and only
 * when an admin has created an ACTIVE override row for that college. Absence →
 * the college uses the global config, so nothing changes until an admin opts in.
 */
async function getRewardConfigForCollege(supabase, collegeId) {
  const base = await getRewardConfig(supabase);
  if (!collegeId) return base;
  try {
    const { data, error } = await supabase
      .from('wallet_reward_config_college')
      .select('first_order_amounts, subsequent_weights, is_active')
      .eq('college_id', collegeId)
      .maybeSingle();
    if (error) { if (isMissingSchema(error)) return base; throw error; }
    if (data && data.is_active) {
      return {
        ...base, // keep global rewards_start_at (launch cutoff is global)
        first_order_amounts: data.first_order_amounts || base.first_order_amounts,
        subsequent_weights: data.subsequent_weights || base.subsequent_weights,
      };
    }
    return base;
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[WALLET] getRewardConfigForCollege failed:', e.message);
    return base;
  }
}

/** Shape a reward row for the client. Amount hidden until scratched/revealed. */
function sanitizeReward(r) {
  const revealed = r.status !== 'pending'; // scratched / credited / void
  return {
    id: r.id,
    orderId: r.order_id,
    status: r.status, // pending | scratched | credited | void
    isFirstOrder: r.is_first_order,
    rewardTier: r.reward_tier,
    orderNumber: r.order_number,
    vendorName: r.vendor_name,
    deliveredAt: r.order_delivered_at || null,
    createdAt: r.created_at,
    scratchedAt: r.scratched_at,
    amount: revealed ? paiseToRupees(r.amount_paise) : null,
  };
}

/**
 * Create a pending scratch reward for ONE order (called at order creation so the
 * card is available immediately after placement). Idempotent via UNIQUE(order_id).
 * Skips cancelled/rejected orders and anything placed before the launch cutoff.
 * The customer's first-ever rewarded order gets ₹4–₹6; later ones get ₹0–₹3.
 * Never throws. Returns the order id if a reward exists/was created, else null.
 */
async function generateRewardForOrder(supabase, order) {
  try {
    if (!order || !order.id || !order.customer_id) return null;
    if (['cancelled', 'rejected'].includes(order.status)) return null;

    // Promotional reward amounts/weights can be targeted per college (migration
    // 040). Resolve by the order's college; falls back to the global config when
    // the college has no active override. Core rules + launch cutoff stay global.
    const config = await getRewardConfigForCollege(supabase, order.college_id || null);
    const cutoffMs = config.rewards_start_at ? new Date(config.rewards_start_at).getTime() : 0;
    const createdMs = new Date(order.created_at || order.order_date || Date.now()).getTime();
    if (createdMs < cutoffMs) return null; // placed before launch → no card

    // Idempotent: reward already exists for this order?
    const { data: existingForOrder, error: exErr } = await supabase
      .from('scratch_card_rewards')
      .select('id')
      .eq('order_id', order.id)
      .maybeSingle();
    if (exErr && isMissingSchema(exErr)) return null;
    if (existingForOrder) return order.id;

    // First-ever reward for this customer?
    const { count } = await supabase
      .from('scratch_card_rewards')
      .select('id', { count: 'exact', head: true })
      .eq('customer_id', order.customer_id);
    const isFirst = (count || 0) === 0;

    const amountRupees = isFirst
      ? pickFirstOrderAmount(config.first_order_amounts)
      : pickSubsequentAmount(config.subsequent_weights);

    const row = {
      customer_id: order.customer_id,
      order_id: order.id,
      amount_paise: rupeesToPaise(amountRupees),
      is_first_order: isFirst,
      reward_tier: isFirst ? 'first' : 'subsequent',
      status: 'pending',
      order_number: order.order_number || null,
      vendor_name: order.vendor_name || null,
      order_delivered_at: order.delivered_at || null,
    };

    const { error: insErr } = await supabase
      .from('scratch_card_rewards')
      .upsert([row], { onConflict: 'order_id', ignoreDuplicates: true });
    if (insErr && insErr.code !== '23505') {
      if (isMissingSchema(insErr)) return null;
      console.warn('[WALLET] generateRewardForOrder insert failed (non-fatal):', insErr.message);
      return null;
    }
    return order.id;
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[WALLET] generateRewardForOrder error:', e.message);
    return null;
  }
}

/**
 * Ensure a reward exists for a specific order owned by the customer, then return
 * it (sanitized). Used by the order-success screen to show the card immediately.
 */
async function ensureRewardForOrder(supabase, orderId, customerId) {
  try {
    if (!orderId || !customerId) return null;
    const { data: order, error: oErr } = await supabase
      .from('orders')
      .select('id, customer_id, status, created_at, order_date, delivered_at, order_number, vendor_name, college_id')
      .eq('id', orderId)
      .maybeSingle();
    if (oErr) { if (isMissingSchema(oErr)) return null; throw oErr; }
    if (!order || String(order.customer_id) !== String(customerId)) return null;

    await generateRewardForOrder(supabase, order);

    const { data: reward, error: rErr } = await supabase
      .from('scratch_card_rewards')
      .select('id, order_id, status, is_first_order, reward_tier, amount_paise, order_number, vendor_name, order_delivered_at, created_at, scratched_at')
      .eq('order_id', orderId)
      .maybeSingle();
    if (rErr) { if (isMissingSchema(rErr)) return null; throw rErr; }
    return reward ? sanitizeReward(reward) : null;
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[WALLET] ensureRewardForOrder error:', e.message);
    return null;
  }
}

/** Reconcile the customer's rewards against order status (credit delivered / void cancelled). */
async function reconcileRewards(supabase, customerId) {
  if (!customerId) return;
  try {
    const { error } = await supabase.rpc('reconcile_customer_rewards', { p_customer_id: customerId });
    if (error && !isMissingSchema(error)) console.warn('[WALLET] reconcile failed:', error.message);
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[WALLET] reconcile error:', e.message);
  }
}

/**
 * Sync a customer's rewards: generate a pending card for any paid order placed
 * from the launch cutoff onward that doesn't have one yet (backstop for the
 * at-placement hook), then reconcile credits/voids. Never throws.
 */
async function syncCustomerRewards(supabase, customerId) {
  if (!customerId) return { generated: 0 };
  try {
    const config = await getRewardConfig(supabase);
    const cutoffMs = config.rewards_start_at ? new Date(config.rewards_start_at).getTime() : 0;
    const cutoffIso = new Date(cutoffMs).toISOString();

    const { data: orders, error: ordErr } = await supabase
      .from('orders')
      .select('id, customer_id, status, created_at, order_date, delivered_at, order_number, vendor_name, college_id')
      .eq('customer_id', customerId)
      .gte('created_at', cutoffIso)
      .order('created_at', { ascending: true });
    if (ordErr) { if (isMissingSchema(ordErr)) return { generated: 0 }; throw ordErr; }

    const eligible = (orders || []).filter((o) => !['cancelled', 'rejected'].includes(o.status));
    if (eligible.length) {
      const { data: existing } = await supabase
        .from('scratch_card_rewards')
        .select('order_id')
        .eq('customer_id', customerId);
      const have = new Set((existing || []).map((r) => r.order_id));
      for (const o of eligible) {
        if (!have.has(o.id)) await generateRewardForOrder(supabase, o);
      }
    }

    await reconcileRewards(supabase, customerId);
    return { generated: 0 };
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[WALLET] syncCustomerRewards error:', e.message);
    return { generated: 0 };
  }
}

/**
 * Return the customer's rewards, sanitized. Pending (unscratched) rewards NEVER
 * include the amount — it is revealed only on scratch, so it can't be peeked.
 */
async function listRewards(supabase, customerId) {
  if (!customerId) return [];
  try {
    const { data, error } = await supabase
      .from('scratch_card_rewards')
      .select('id, order_id, status, is_first_order, reward_tier, amount_paise, order_number, vendor_name, order_delivered_at, created_at, scratched_at')
      .eq('customer_id', customerId)
      .order('created_at', { ascending: false });
    if (error) {
      if (isMissingSchema(error)) return [];
      throw error;
    }
    return (data || []).map(sanitizeReward);
  } catch (e) {
    console.warn('[WALLET] listRewards failed:', e.message);
    return [];
  }
}

/** Recent ledger entries for the customer (amounts in rupees). */
async function listTransactions(supabase, customerId, { limit = 50 } = {}) {
  if (!customerId) return [];
  try {
    const { data, error } = await supabase
      .from('wallet_transactions')
      .select('id, order_id, reward_id, type, amount_paise, balance_before_paise, balance_after_paise, description, status, created_at')
      .eq('customer_id', customerId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      if (isMissingSchema(error)) return [];
      throw error;
    }
    return (data || []).map((t) => ({
      id: t.id,
      orderId: t.order_id,
      rewardId: t.reward_id,
      type: t.type,
      amount: paiseToRupees(t.amount_paise),
      balanceBefore: paiseToRupees(t.balance_before_paise),
      balanceAfter: paiseToRupees(t.balance_after_paise),
      description: t.description,
      status: t.status,
      createdAt: t.created_at,
    }));
  } catch (e) {
    console.warn('[WALLET] listTransactions failed:', e.message);
    return [];
  }
}

/**
 * Reveal (scratch) a reward via the reveal_scratch_reward RPC. Reveals the
 * amount; credits immediately only if the order is already delivered, otherwise
 * the credit is deferred to delivery (reward_status = 'scratched'). Voids if the
 * order is cancelled/rejected. Atomic + idempotent.
 * Returns { ok, amount, rewardStatus, credited, pendingDelivery, void,
 * newBalance, unlocked, already, isFirstOrder } or { ok:false, notFound:true }.
 */
async function revealReward(supabase, customerId, rewardId) {
  if (!customerId || !rewardId) return { ok: false, notFound: true };
  try {
    const { data, error } = await supabase.rpc('reveal_scratch_reward', {
      p_reward_id: rewardId,
      p_customer_id: customerId,
    });
    if (error) {
      if (isMissingSchema(error)) return { ok: false, notFound: true };
      throw error;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return { ok: false, notFound: true };
    const isVoid = row.reward_status === 'void';
    return {
      ok: true,
      amount: paiseToRupees(row.amount_paise),
      amountPaise: Number(row.amount_paise) || 0,
      rewardStatus: row.reward_status,
      credited: !!row.credited,
      pendingDelivery: !isVoid && !row.credited,
      void: isVoid,
      newBalance: paiseToRupees(row.new_balance_paise),
      newBalancePaise: Number(row.new_balance_paise) || 0,
      already: !!row.already,
      unlocked: !!row.unlocked,
      isFirstOrder: !!row.is_first_order,
    };
  } catch (e) {
    console.warn('[WALLET] revealReward failed:', e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * Reserve spendable balance for an in-flight prepaid checkout.
 * Returns { ok, remainingPaise } on success, { ok: false } if insufficient.
 */
async function reserveForCheckout(supabase, { customerId, amountPaise, razorpayOrderId, expiresAt }) {
  try {
    const { data, error } = await supabase.rpc('wallet_reserve', {
      p_customer_id: customerId,
      p_amount_paise: amountPaise,
      p_rzp_order_id: razorpayOrderId,
      p_expires_at: expiresAt,
    });
    if (error) {
      if (isMissingSchema(error)) return { ok: false, reason: 'unavailable' };
      throw error;
    }
    const remaining = typeof data === 'number' ? data : (Array.isArray(data) ? data[0] : null);
    if (remaining == null || remaining < 0) return { ok: false, reason: 'insufficient' };
    return { ok: true, remainingPaise: remaining };
  } catch (e) {
    console.warn('[WALLET] reserveForCheckout failed:', e.message);
    return { ok: false, reason: 'error', error: e.message };
  }
}

/**
 * Settle a hold into a committed DEBIT once the order exists. Idempotent.
 * Returns the settled amount in paise (0 when there was no active hold). Never
 * throws into the order-creation flow.
 */
async function settleHold(supabase, { razorpayOrderId, orderId }) {
  if (!razorpayOrderId || !orderId) return 0;
  try {
    const { data, error } = await supabase.rpc('wallet_settle_hold', {
      p_rzp_order_id: razorpayOrderId,
      p_order_id: orderId,
    });
    if (error) {
      if (!isMissingSchema(error)) {
        console.warn('[WALLET] settleHold RPC error (non-fatal):', error.message);
      }
      return 0;
    }
    const settled = typeof data === 'number' ? data : (Array.isArray(data) ? data[0] : 0);
    return Number(settled) || 0;
  } catch (e) {
    console.warn('[WALLET] settleHold failed (non-fatal):', e.message);
    return 0;
  }
}

/** Explicitly release a hold (payment abandoned / failed). Returns boolean. */
async function releaseHold(supabase, { razorpayOrderId, customerId }) {
  if (!razorpayOrderId || !customerId) return false;
  try {
    const { data, error } = await supabase.rpc('wallet_release_hold', {
      p_rzp_order_id: razorpayOrderId,
      p_customer_id: customerId,
    });
    if (error) {
      if (!isMissingSchema(error)) console.warn('[WALLET] releaseHold error:', error.message);
      return false;
    }
    return !!(Array.isArray(data) ? data[0] : data);
  } catch (e) {
    console.warn('[WALLET] releaseHold failed:', e.message);
    return false;
  }
}

/**
 * Compute the authoritative wallet redemption for a prepaid order.
 * Clamps to: unlocked wallet, spendable balance, whole rupees, and leaves at
 * least ₹1 (100 paise) payable through Razorpay.
 *
 * @returns { redeemPaise, redeemRupees, netAmountPaise } where netAmountPaise is
 *          the Razorpay charge after redemption. redeemPaise is 0 when wallet is
 *          not used / not eligible.
 */
function computeRedemption({ requestedRedeemRupees, finalAmountRupees, summary }) {
  const finalPaise = rupeesToPaise(finalAmountRupees);
  if (!summary || !summary.unlocked || summary.spendablePaise <= 0) {
    return { redeemPaise: 0, redeemRupees: 0, netAmountPaise: finalPaise };
  }
  // Keep at least ₹1 payable online.
  const maxByOrderPaise = Math.max(finalPaise - 100, 0);
  const requestedPaise = rupeesToPaise(requestedRedeemRupees);
  let redeemPaise = Math.min(requestedPaise, summary.spendablePaise, maxByOrderPaise);
  // Redeem in whole rupees to keep order math clean.
  redeemPaise = Math.floor(redeemPaise / 100) * 100;
  if (redeemPaise < 0) redeemPaise = 0;
  return {
    redeemPaise,
    redeemRupees: paiseToRupees(redeemPaise),
    netAmountPaise: finalPaise - redeemPaise,
  };
}

module.exports = {
  REWARD_THRESHOLD_PAISE,
  FIRST_ORDER_AMOUNTS,
  SUBSEQUENT_AMOUNTS,
  rupeesToPaise,
  paiseToRupees,
  getOrCreateWallet,
  getWalletSummary,
  getRewardConfig,
  getRewardConfigForCollege,
  generateRewardForOrder,
  ensureRewardForOrder,
  reconcileRewards,
  syncCustomerRewards,
  listRewards,
  listTransactions,
  revealReward,
  reserveForCheckout,
  settleHold,
  releaseHold,
  computeRedemption,
  pickFirstOrderAmount,
  pickSubsequentAmount,
};
