/**
 * Admin Streak Router — mounted at /api/admin/streaks
 *
 * NIVA Streak campaign management. Every route requires the admin role. A
 * campaign owns exactly one reward coupon row in the existing `coupons` table
 * (flagged requires_entitlement so it is NOT a public promo code); the coupon's
 * discount math is therefore handled by the live coupon engine, while per-
 * customer unlock + expiry live in streak_customer_coupons.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const streak = require('../lib/streakService');

const router = express.Router();

router.use(authenticateToken, requireRole('admin'));

const DISCOUNT_TYPES = ['percentage', 'flat'];

/** Validate the shared create/edit payload. Returns an error string or null. */
function validatePayload(b, { isCreate }) {
  if (isCreate || b.name !== undefined) {
    if (!b.name || !String(b.name).trim()) return 'Campaign name is required.';
  }
  const durationDays = parseInt(b.durationDays, 10);
  const requiredDays = parseInt(b.requiredDays, 10);
  if (isCreate || b.durationDays !== undefined) {
    if (!Number.isFinite(durationDays) || durationDays <= 0) return 'Campaign duration (days) must be a positive number.';
  }
  if (isCreate || b.requiredDays !== undefined) {
    if (!Number.isFinite(requiredDays) || requiredDays <= 0) return 'Required ordering days must be a positive number.';
  }
  if (Number.isFinite(durationDays) && Number.isFinite(requiredDays) && requiredDays > durationDays) {
    return 'Required ordering days cannot exceed the campaign duration.';
  }
  if (isCreate || b.couponValidityDays !== undefined) {
    const v = parseInt(b.couponValidityDays, 10);
    if (!Number.isFinite(v) || v <= 0) return 'Coupon validity (days) must be a positive number.';
  }
  if (isCreate || b.discountType !== undefined || b.discountValue !== undefined) {
    if (!DISCOUNT_TYPES.includes(b.discountType)) return 'Discount type must be "percentage" or "flat".';
    const dv = parseFloat(b.discountValue);
    if (!Number.isFinite(dv) || dv <= 0) return 'Discount value must be greater than 0.';
    if (b.discountType === 'percentage' && dv > 100) return 'Percentage discount cannot exceed 100%.';
  }
  if (isCreate || (b.startDate !== undefined && b.endDate !== undefined)) {
    if (!b.startDate || !b.endDate) return 'Start date and end date are required.';
    if (new Date(b.endDate).getTime() <= new Date(b.startDate).getTime()) {
      return 'End date must be after the start date.';
    }
  }
  return null;
}

/** Build the `coupons` row for a streak reward from the payload. */
function buildRewardCouponPayload(b) {
  const payload = {};
  const set = (k, v) => { if (v !== undefined) payload[k] = v; };
  if (b.couponName !== undefined) set('coupon_name', b.couponName || null);
  if (b.description !== undefined) set('description', b.description || null);
  if (b.discountType !== undefined) set('discount_type', b.discountType);
  if (b.discountValue !== undefined) set('discount_value', parseFloat(b.discountValue) || 0);
  if (b.maxDiscount !== undefined) set('max_discount', b.maxDiscount !== '' && b.maxDiscount != null ? parseFloat(b.maxDiscount) : null);
  if (b.minOrderValue !== undefined) set('min_order_value', b.minOrderValue !== '' && b.minOrderValue != null ? parseFloat(b.minOrderValue) : 0);
  return payload;
}

// ─── GET / — list campaigns with reward + aggregate counts ──────────────────
router.get('/', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data: campaigns, error } = await supabase
      .from('streak_campaigns')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;

    const couponIds = [...new Set((campaigns || []).map((c) => c.coupon_id).filter(Boolean))];
    const couponById = {};
    if (couponIds.length) {
      const { data: coupons } = await supabase
        .from('coupons')
        .select('id, coupon_code, coupon_name, discount_type, discount_value, max_discount, min_order_value, is_active')
        .in('id', couponIds);
      (coupons || []).forEach((c) => { couponById[c.id] = c; });
    }

    // Aggregate per-campaign counts from the entitlement + participant tables.
    const enriched = [];
    for (const c of campaigns || []) {
      let unlocked = 0, redeemed = 0, completed = 0, inProgress = 0;
      try {
        const [uRes, rRes, compRes, progRes] = await Promise.all([
          supabase.from('streak_customer_coupons').select('id', { count: 'exact', head: true }).eq('campaign_id', c.id),
          supabase.from('streak_customer_coupons').select('id', { count: 'exact', head: true }).eq('campaign_id', c.id).not('redeemed_at', 'is', null),
          supabase.from('streak_participants').select('id', { count: 'exact', head: true }).eq('campaign_id', c.id).eq('status', 'completed'),
          supabase.from('streak_participants').select('id', { count: 'exact', head: true }).eq('campaign_id', c.id).eq('status', 'in_progress'),
        ]);
        unlocked = uRes.count || 0;
        redeemed = rRes.count || 0;
        completed = compRes.count || 0;
        inProgress = progRes.count || 0;
      } catch { /* non-fatal */ }
      enriched.push({ ...c, reward: couponById[c.coupon_id] || null, counts: { unlocked, redeemed, completed, inProgress } });
    }

    return res.json({ success: true, campaigns: enriched });
  } catch (err) {
    console.error('[ADMIN-STREAK] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load campaigns.' });
  }
});

// ─── POST / — create campaign + its reward coupon ───────────────────────────
router.post('/', async (req, res) => {
  const supabase = getSupabase();
  try {
    const b = req.body || {};
    const err = validatePayload(b, { isCreate: true });
    if (err) return res.status(400).json({ success: false, message: err });

    const code = String(b.couponCode || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ success: false, message: 'Coupon code is required.' });

    // Coupon codes are globally unique.
    const { data: existing } = await supabase
      .from('coupons').select('id').eq('coupon_code', code).maybeSingle();
    if (existing) return res.status(400).json({ success: false, message: 'Coupon code already exists.' });

    // 1) Create the gated reward coupon.
    const couponRow = {
      ...buildRewardCouponPayload(b),
      coupon_code: code,
      coupon_type: 'fastfood',
      product_name: 'NIVA Streak Reward',
      product_type: 'fastfood',
      requires_entitlement: true,
      is_active: true,
    };
    const { data: coupon, error: cErr } = await supabase
      .from('coupons').insert([couponRow]).select().single();
    if (cErr) throw cErr;

    // 2) Create the campaign linked to the coupon.
    //    College targeting (migration 040): collegeId '' / 'all' / null → NULL
    //    (every college); a specific UUID → that college only.
    const collegeId = b.collegeId && b.collegeId !== 'all' ? String(b.collegeId) : null;
    const campaignRow = {
      name: String(b.name).trim(),
      description: b.description || null,
      duration_days: parseInt(b.durationDays, 10),
      required_days: parseInt(b.requiredDays, 10),
      coupon_id: coupon.id,
      coupon_code: code,
      coupon_validity_days: parseInt(b.couponValidityDays, 10),
      start_date: new Date(b.startDate).toISOString(),
      end_date: new Date(b.endDate).toISOString(),
      is_active: typeof b.isActive === 'boolean' ? b.isActive : true,
      college_id: collegeId,
    };
    const { data: campaign, error: campErr } = await supabase
      .from('streak_campaigns').insert([campaignRow]).select().single();
    if (campErr) {
      // Roll back the orphaned coupon so a failed create leaves no debris.
      await supabase.from('coupons').delete().eq('id', coupon.id);
      throw campErr;
    }

    return res.json({ success: true, campaign: { ...campaign, reward: coupon } });
  } catch (err) {
    console.error('[ADMIN-STREAK] POST / error:', err.message);
    return res.status(500).json({ success: false, message: err.message || 'Failed to create campaign.' });
  }
});

// ─── PUT /:id — edit campaign (+ reward coupon) / toggle active ─────────────
router.put('/:id', async (req, res) => {
  const supabase = getSupabase();
  try {
    const { id } = req.params;
    const b = req.body || {};

    const { data: campaign, error: getErr } = await supabase
      .from('streak_campaigns').select('*').eq('id', id).maybeSingle();
    if (getErr) throw getErr;
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });

    // Quick toggle: { isActive } only.
    const isToggleOnly = Object.keys(b).length === 1 && typeof b.isActive === 'boolean';
    if (!isToggleOnly) {
      const err = validatePayload(b, { isCreate: false });
      if (err) return res.status(400).json({ success: false, message: err });
    }

    // Update the reward coupon's discount fields if provided. The coupon_code is
    // immutable once set (customers may already hold it). Per-customer expiry of
    // ALREADY-unlocked coupons is snapshotted in streak_customer_coupons and is
    // never changed here — only future unlocks use the new validity.
    const rewardPatch = buildRewardCouponPayload(b);
    if (Object.keys(rewardPatch).length && campaign.coupon_id) {
      rewardPatch.updated_at = new Date().toISOString();
      // Check the error — otherwise a failed reward-coupon update would still
      // return success and the admin would think the discount changed when it didn't.
      const { error: rErr } = await supabase.from('coupons').update(rewardPatch).eq('id', campaign.coupon_id);
      if (rErr) throw rErr;
    }

    const patch = {};
    const set = (k, v) => { if (v !== undefined) patch[k] = v; };
    if (b.name !== undefined) set('name', String(b.name).trim());
    if (b.description !== undefined) set('description', b.description || null);
    if (b.durationDays !== undefined) set('duration_days', parseInt(b.durationDays, 10));
    if (b.requiredDays !== undefined) set('required_days', parseInt(b.requiredDays, 10));
    if (b.couponValidityDays !== undefined) set('coupon_validity_days', parseInt(b.couponValidityDays, 10));
    if (b.startDate !== undefined) set('start_date', new Date(b.startDate).toISOString());
    if (b.endDate !== undefined) set('end_date', new Date(b.endDate).toISOString());
    if (typeof b.isActive === 'boolean') set('is_active', b.isActive);
    // College targeting: '' / 'all' / null → NULL (every college); UUID → that college.
    if (b.collegeId !== undefined) set('college_id', b.collegeId && b.collegeId !== 'all' ? String(b.collegeId) : null);
    patch.updated_at = new Date().toISOString();

    const { data: updated, error: updErr } = await supabase
      .from('streak_campaigns').update(patch).eq('id', id).select().single();
    if (updErr) throw updErr;

    return res.json({ success: true, campaign: updated });
  } catch (err) {
    console.error('[ADMIN-STREAK] PUT /:id error:', err.message);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update campaign.' });
  }
});

// ─── GET /:id/participants — per-customer progress from order records ────────
router.get('/:id/participants', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { id } = req.params;
    const { data: campaign, error } = await supabase
      .from('streak_campaigns').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });

    const participants = await streak.adminComputeCampaignProgress(supabase, campaign);
    return res.json({ success: true, campaign, participants });
  } catch (err) {
    console.error('[ADMIN-STREAK] GET /:id/participants error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load participants.' });
  }
});

module.exports = router;
