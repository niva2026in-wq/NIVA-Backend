/**
 * streakService.js — NIVA Streak (customer loyalty) engine.
 *
 * Source of truth = the `orders` table. Progress is the number of DISTINCT IST
 * calendar dates on which the customer PLACED an order, with the placement date
 * inside the campaign window [start_date, end_date]. An order counts as soon as
 * it is placed — delivery is NOT required — for any status EXCEPT 'cancelled' /
 * 'rejected' (so a cancelled order can't farm the streak). Orders from BOTH NIVA
 * Foods (restaurant_id set) and NIVA Deliveries (restaurant_id null,
 * delivery_type 'room') count toward the same streak.
 *
 * When a customer reaches `required_days` distinct days, ONE reward coupon is
 * unlocked: a row in `streak_customer_coupons` with a per-customer expiry
 * computed from the customer's own unlock timestamp and the admin-configured
 * validity (days). The UNIQUE(campaign_id, customer_id) constraint guarantees a
 * customer can never receive two rewards from one campaign, regardless of how
 * many times sync runs (page refreshes, duplicate order events, etc.).
 *
 * Every function is defensive and NEVER throws into order/delivery flows.
 */

// IST business day. Matches the inline offset already used by adminAnalytics.js.
// India has no DST, so a fixed +5:30 offset is exact.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Map a UTC/ISO timestamp to its IST calendar date key 'YYYY-MM-DD'. */
function istDateKey(iso) {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Postgres "missing table/column" error detection (pre-migration safety). */
function isMissingSchema(error) {
  if (!error) return false;
  const code = error.code || '';
  const msg = (error.message || '').toLowerCase();
  return (
    code === '42P01' || // undefined_table
    code === '42703' || // undefined_column
    code === 'PGRST204' || // PostgREST: column not found
    msg.includes('does not exist') ||
    msg.includes('could not find')
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolve a customer's college_id from their profile (null if unknown). */
async function getCustomerCollegeId(supabase, customerId) {
  if (!customerId) return null;
  try {
    const { data } = await supabase
      .from('customers')
      .select('college_id')
      .eq('id', customerId)
      .maybeSingle();
    return data?.college_id || null;
  } catch {
    return null;
  }
}

/**
 * Active campaigns the engine should evaluate (admin-enabled).
 *
 * College scoping (migration 040): a campaign with college_id = NULL applies to
 * EVERY college; a campaign with a specific college_id applies ONLY to that
 * college. Pass opts.customerScoped = true to filter for a single customer:
 *   • valid collegeId → global (NULL) + that college's campaigns
 *   • no/invalid collegeId → global campaigns ONLY (never leak a college's)
 * Admin/unscoped callers omit opts and get every active campaign.
 */
async function listActiveCampaigns(supabase, opts = {}) {
  const { customerScoped = false, collegeId = null } = opts;
  try {
    let q = supabase.from('streak_campaigns').select('*').eq('is_active', true);
    if (customerScoped) {
      q = (collegeId && UUID_RE.test(String(collegeId)))
        ? q.or(`college_id.is.null,college_id.eq.${collegeId}`)
        : q.is('college_id', null);
    }
    const { data, error } = await q.order('created_at', { ascending: false });
    if (error) { if (isMissingSchema(error)) return []; throw error; }
    return data || [];
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[STREAK] listActiveCampaigns failed:', e.message);
    return [];
  }
}

/**
 * Compute a single customer's progress for a campaign from the orders table.
 * Returns { completedDays, qualifyingDates: string[], requiredDays, completed }.
 */
async function computeProgress(supabase, campaign, customerId) {
  const requiredDays = parseInt(campaign.required_days, 10) || 0;
  const empty = { completedDays: 0, qualifyingDates: [], requiredDays, completed: false };
  if (!customerId) return empty;
  try {
    const startIso = new Date(campaign.start_date).toISOString();
    const endIso = new Date(campaign.end_date).toISOString();

    // Orders this customer PLACED inside the window count as soon as the order
    // is placed — delivery is NOT required. Every status qualifies EXCEPT
    // 'cancelled' / 'rejected'. We scope by created_at (≈ placement) and bucket
    // by the IST date of order_date (the ordering day), counting each calendar
    // date at most once. Both platforms are included because we do NOT filter on
    // restaurant_id / delivery_type.
    const { data, error } = await supabase
      .from('orders')
      .select('id, order_date, created_at, status')
      .eq('customer_id', customerId)
      .not('status', 'in', '(cancelled,rejected)')
      .gte('created_at', startIso)
      .lte('created_at', endIso);
    if (error) { if (isMissingSchema(error)) return empty; throw error; }

    const dateSet = new Set();
    for (const o of data || []) {
      const key = istDateKey(o.order_date || o.created_at);
      if (key) dateSet.add(key);
    }
    const qualifyingDates = Array.from(dateSet).sort();
    const completedDays = qualifyingDates.length;
    return {
      completedDays,
      qualifyingDates,
      requiredDays,
      completed: requiredDays > 0 && completedDays >= requiredDays,
    };
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[STREAK] computeProgress failed:', e.message);
    return empty;
  }
}

/**
 * Idempotently unlock the reward coupon for a customer who completed a campaign.
 * The UNIQUE(campaign_id, customer_id) constraint + ignoreDuplicates upsert make
 * this safe under any number of concurrent / repeated calls. Returns true only
 * when a NEW entitlement row was created.
 */
async function unlockRewardIfCompleted(supabase, campaign, customerId, progress) {
  try {
    if (!campaign || !customerId) return false;
    if (!progress || !progress.completed) return false;
    if (!campaign.coupon_id || !campaign.coupon_code) return false; // no reward configured

    // Already unlocked? (fast path; the unique constraint is the real guard.)
    const { data: existing, error: exErr } = await supabase
      .from('streak_customer_coupons')
      .select('id')
      .eq('campaign_id', campaign.id)
      .eq('customer_id', customerId)
      .maybeSingle();
    if (exErr && isMissingSchema(exErr)) return false;
    if (existing) return false;

    const validityDays = parseInt(campaign.coupon_validity_days, 10) || 0;
    const now = Date.now();
    const unlockedAt = new Date(now).toISOString();
    const expiresAt = new Date(now + validityDays * 24 * 60 * 60 * 1000).toISOString();

    const { data: inserted, error: insErr } = await supabase
      .from('streak_customer_coupons')
      .upsert([{
        campaign_id: campaign.id,
        customer_id: customerId,
        coupon_id: campaign.coupon_id,
        coupon_code: campaign.coupon_code,
        unlocked_at: unlockedAt,
        expires_at: expiresAt,
      }], { onConflict: 'campaign_id,customer_id', ignoreDuplicates: true })
      .select('id');
    if (insErr) {
      if (insErr.code === '23505' || isMissingSchema(insErr)) return false;
      console.warn('[STREAK] unlock insert failed (non-fatal):', insErr.message);
      return false;
    }
    return Array.isArray(inserted) && inserted.length > 0;
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[STREAK] unlockRewardIfCompleted error:', e.message);
    return false;
  }
}

/** Upsert the derived progress cache row for admin listings / fast reads. */
async function upsertParticipant(supabase, campaign, customerId, progress) {
  try {
    const row = {
      campaign_id: campaign.id,
      customer_id: customerId,
      completed_days: progress.completedDays,
      qualifying_dates: progress.qualifyingDates,
      status: progress.completed ? 'completed' : 'in_progress',
      completed_at: progress.completed ? new Date().toISOString() : null,
    };
    const { error } = await supabase
      .from('streak_participants')
      .upsert([row], { onConflict: 'campaign_id,customer_id' });
    if (error && !isMissingSchema(error) && error.code !== '23505') {
      // A completed_at overwrite race is harmless; only log real failures.
      console.warn('[STREAK] upsertParticipant failed (non-fatal):', error.message);
    }
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[STREAK] upsertParticipant error:', e.message);
  }
}

/**
 * Recompute every active campaign for one customer: refresh the progress cache
 * and unlock any newly-completed reward. Safe to call on every read and from the
 * delivered-order transition. Never throws.
 */
async function syncCustomerStreaks(supabase, customerId) {
  if (!customerId) return { unlocked: 0 };
  let unlocked = 0;
  try {
    // College scoping: only this customer's college campaigns (+ global ones)
    // progress and can unlock, so a college-specific campaign never unlocks for
    // another college's customer.
    const collegeId = await getCustomerCollegeId(supabase, customerId);
    const campaigns = await listActiveCampaigns(supabase, { customerScoped: true, collegeId });
    for (const campaign of campaigns) {
      const progress = await computeProgress(supabase, campaign, customerId);
      await upsertParticipant(supabase, campaign, customerId, progress);
      if (progress.completed) {
        const didUnlock = await unlockRewardIfCompleted(supabase, campaign, customerId, progress);
        if (didUnlock) unlocked += 1;
      }
    }
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[STREAK] syncCustomerStreaks error:', e.message);
  }
  return { unlocked };
}

/** Coupon reward summary shaped for customer display. */
function shapeReward(coupon) {
  if (!coupon) return null;
  return {
    code: coupon.coupon_code,
    name: coupon.coupon_name || coupon.coupon_code,
    discountType: coupon.discount_type,
    discountValue: coupon.discount_value != null ? Number(coupon.discount_value) : null,
    maxDiscount: coupon.max_discount != null ? Number(coupon.max_discount) : null,
    minOrderValue: coupon.min_order_value != null ? Number(coupon.min_order_value) : 0,
  };
}

/** Human-readable reward label, e.g. "20% OFF (up to ₹50)" or "₹75 OFF". */
function rewardLabel(reward) {
  if (!reward) return '';
  if (reward.discountType === 'percentage') {
    const cap = reward.maxDiscount ? ` up to ₹${reward.maxDiscount}` : '';
    return `${reward.discountValue}% OFF${cap}`;
  }
  return `₹${reward.discountValue} OFF`;
}

/**
 * Build the customer-facing streak view: active campaigns with this customer's
 * progress, reward details, and unlocked-coupon info (code + expiry) when earned.
 * Runs a sync first so progress + any unlock are current.
 */
async function getCustomerStreakView(supabase, customerId) {
  await syncCustomerStreaks(supabase, customerId);

  // Same college scoping as the sync above — the customer only ever SEES global
  // campaigns + their own college's campaigns.
  const collegeId = await getCustomerCollegeId(supabase, customerId);
  const campaigns = await listActiveCampaigns(supabase, { customerScoped: true, collegeId });
  if (campaigns.length === 0) return [];

  // Resolve reward coupons + this customer's entitlements in bulk.
  const couponIds = [...new Set(campaigns.map((c) => c.coupon_id).filter(Boolean))];
  const couponById = {};
  if (couponIds.length) {
    try {
      const { data } = await supabase
        .from('coupons')
        .select('id, coupon_code, coupon_name, discount_type, discount_value, max_discount, min_order_value')
        .in('id', couponIds);
      (data || []).forEach((c) => { couponById[c.id] = c; });
    } catch { /* non-fatal */ }
  }

  let entByCampaign = {};
  try {
    const { data } = await supabase
      .from('streak_customer_coupons')
      .select('campaign_id, coupon_code, unlocked_at, expires_at, redeemed_at')
      .eq('customer_id', customerId);
    (data || []).forEach((e) => { entByCampaign[e.campaign_id] = e; });
  } catch { /* non-fatal */ }

  const nowMs = Date.now();
  const out = [];
  for (const c of campaigns) {
    const progress = await computeProgress(supabase, c, customerId);
    const reward = shapeReward(couponById[c.coupon_id]);
    const ent = entByCampaign[c.id] || null;
    const endMs = new Date(c.end_date).getTime();
    const remainingCampaignDays = Math.max(0, Math.ceil((endMs - nowMs) / (24 * 60 * 60 * 1000)));

    let couponInfo = null;
    if (ent) {
      const expMs = new Date(ent.expires_at).getTime();
      couponInfo = {
        code: ent.coupon_code,
        unlockedAt: ent.unlocked_at,
        expiresAt: ent.expires_at,
        redeemed: !!ent.redeemed_at,
        expired: expMs < nowMs,
      };
    }

    out.push({
      campaignId: c.id,
      name: c.name,
      description: c.description || '',
      durationDays: c.duration_days,
      requiredDays: progress.requiredDays,
      completedDays: Math.min(progress.completedDays, progress.requiredDays),
      rawCompletedDays: progress.completedDays,
      remainingDays: Math.max(0, progress.requiredDays - progress.completedDays),
      qualifyingDates: progress.qualifyingDates,
      startDate: c.start_date,
      endDate: c.end_date,
      remainingCampaignDays,
      reward,
      rewardLabel: rewardLabel(reward),
      completed: progress.completed,
      coupon: couponInfo,
    });
  }
  return out;
}

/** List a customer's redeemable streak coupons (for the checkout picker). */
async function getRedeemableCoupons(supabase, customerId) {
  if (!customerId) return [];
  try {
    const { data, error } = await supabase
      .from('streak_customer_coupons')
      .select('coupon_code, coupon_id, unlocked_at, expires_at, redeemed_at, campaign_id')
      .eq('customer_id', customerId)
      .is('redeemed_at', null)
      .order('unlocked_at', { ascending: false });
    if (error) { if (isMissingSchema(error)) return []; throw error; }

    const now = Date.now();
    const live = (data || []).filter((e) => new Date(e.expires_at).getTime() >= now);
    if (live.length === 0) return [];

    const couponIds = [...new Set(live.map((e) => e.coupon_id).filter(Boolean))];
    const couponById = {};
    if (couponIds.length) {
      const { data: coupons } = await supabase
        .from('coupons')
        .select('id, coupon_code, coupon_name, discount_type, discount_value, max_discount, min_order_value')
        .in('id', couponIds);
      (coupons || []).forEach((c) => { couponById[c.id] = c; });
    }
    const campById = {};
    const campIds = [...new Set(live.map((e) => e.campaign_id).filter(Boolean))];
    if (campIds.length) {
      const { data: camps } = await supabase
        .from('streak_campaigns')
        .select('id, name')
        .in('id', campIds);
      (camps || []).forEach((c) => { campById[c.id] = c; });
    }

    return live.map((e) => {
      const reward = shapeReward(couponById[e.coupon_id]);
      return {
        code: e.coupon_code,
        campaignName: campById[e.campaign_id]?.name || 'NIVA Streak',
        label: rewardLabel(reward),
        minOrderValue: reward?.minOrderValue || 0,
        expiresAt: e.expires_at,
      };
    });
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[STREAK] getRedeemableCoupons error:', e.message);
    return [];
  }
}

/**
 * Admin: compute per-customer progress for one campaign directly from orders,
 * opportunistically unlocking rewards for anyone already completed (idempotent),
 * then join names + entitlement/redemption state for the admin table.
 */
async function adminComputeCampaignProgress(supabase, campaign) {
  const startIso = new Date(campaign.start_date).toISOString();
  const endIso = new Date(campaign.end_date).toISOString();

  const { data: orders, error } = await supabase
    .from('orders')
    .select('customer_id, order_date, created_at, status')
    .not('status', 'in', '(cancelled,rejected)')
    .gte('created_at', startIso)
    .lte('created_at', endIso);
  if (error) { if (isMissingSchema(error)) return []; throw error; }

  // Group distinct IST dates per customer.
  const byCustomer = new Map();
  for (const o of orders || []) {
    if (!o.customer_id) continue;
    const key = istDateKey(o.order_date || o.created_at);
    if (!key) continue;
    if (!byCustomer.has(o.customer_id)) byCustomer.set(o.customer_id, new Set());
    byCustomer.get(o.customer_id).add(key);
  }

  const requiredDays = parseInt(campaign.required_days, 10) || 0;
  let customerIds = [...byCustomer.keys()];
  if (customerIds.length === 0) return [];

  // College scoping (migration 040): a college-specific campaign applies ONLY to
  // that college's customers, so drop everyone whose college does not match
  // BEFORE unlocking or listing. A global campaign (college_id NULL) keeps all.
  if (campaign.college_id) {
    try {
      const collegeById = {};
      for (let i = 0; i < customerIds.length; i += 1000) {
        const chunk = customerIds.slice(i, i + 1000);
        const { data } = await supabase.from('customers').select('id, college_id').in('id', chunk);
        (data || []).forEach((c) => { collegeById[c.id] = c.college_id || null; });
      }
      customerIds = customerIds.filter((cid) => collegeById[cid] === campaign.college_id);
      for (const cid of [...byCustomer.keys()]) {
        if (!collegeById[cid] || collegeById[cid] !== campaign.college_id) byCustomer.delete(cid);
      }
    } catch { /* non-fatal — fall back to unfiltered */ }
    if (customerIds.length === 0) return [];
  }

  // Unlock rewards for any already-completed customer (idempotent) so the admin
  // view and the customer view agree even before the customer opens the app.
  for (const cid of customerIds) {
    const completedDays = byCustomer.get(cid).size;
    if (requiredDays > 0 && completedDays >= requiredDays) {
      await unlockRewardIfCompleted(supabase, campaign, cid, { completed: true });
    }
  }

  // Names.
  const nameById = {};
  try {
    const { data: customers } = await supabase
      .from('customers')
      .select('id, name, phone, email')
      .in('id', customerIds);
    (customers || []).forEach((c) => { nameById[c.id] = c; });
  } catch { /* non-fatal */ }

  // Entitlement / redemption state.
  const entById = {};
  try {
    const { data: ents } = await supabase
      .from('streak_customer_coupons')
      .select('customer_id, coupon_code, unlocked_at, expires_at, redeemed_at')
      .eq('campaign_id', campaign.id)
      .in('customer_id', customerIds);
    (ents || []).forEach((e) => { entById[e.customer_id] = e; });
  } catch { /* non-fatal */ }

  const rows = customerIds.map((cid) => {
    const completedDays = byCustomer.get(cid).size;
    const completed = requiredDays > 0 && completedDays >= requiredDays;
    const ent = entById[cid] || null;
    const cust = nameById[cid] || {};
    let couponState = 'Locked';
    if (ent) couponState = ent.redeemed_at ? 'Redeemed' : 'Unlocked';
    return {
      customerId: cid,
      customerName: cust.name || cust.email || cust.phone || cid.slice(0, 8),
      customerPhone: cust.phone || null,
      requiredDays,
      completedDays,
      status: completed ? 'Completed' : 'In Progress',
      coupon: couponState,
      couponCode: ent?.coupon_code || null,
      unlockedAt: ent?.unlocked_at || null,
      expiresAt: ent?.expires_at || null,
      redeemedAt: ent?.redeemed_at || null,
    };
  });

  // Completed first, then by most progress.
  rows.sort((a, b) => (b.completedDays - a.completedDays));
  return rows;
}

module.exports = {
  IST_OFFSET_MS,
  istDateKey,
  computeProgress,
  syncCustomerStreaks,
  getCustomerStreakView,
  getRedeemableCoupons,
  adminComputeCampaignProgress,
  unlockRewardIfCompleted,
  rewardLabel,
};
