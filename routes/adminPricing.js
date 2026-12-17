/**
 * Admin Price Controller Router — mounted at /api/admin/pricing
 *
 * The centralized pricing surface. All routes require the admin role and use
 * the service-role client. Every change is recorded in pricing_audit_log.
 *
 * Capabilities:
 *   • GET  /colleges                      — college dropdown
 *   • GET  /restaurants?collegeId=        — restaurants in a college (scope picker)
 *   • GET  /charge-config?collegeId=      — GST / handling / platform / COD config
 *   • PUT  /charge-config                 — update charge config (bumps version)
 *   • POST /menu-adjustment/preview       — preview a bulk menu price change
 *   • POST /menu-adjustment/apply         — apply a bulk menu price change
 *   • GET  /menu-adjustments?collegeId=   — adjustment history
 *   • POST /menu-adjustment/:id/reset     — reset (restore base price) an adjustment
 *   • GET  /audit?collegeId=&limit=       — price change history
 *
 * SAFETY MODEL for menu adjustments:
 *   menu_items.base_price preserves the ORIGINAL price. The effective
 *   (customer-facing) price lives in menu_items.price and is ALWAYS recomputed
 *   FROM base_price — never from the current price — so the same adjustment can
 *   never compound, and a reset is a clean restore to base_price.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const pricing = require('../lib/pricing');
const { invalidateCache, loadChargeConfig, DEFAULT_COLLEGE_ID } = require('../lib/pricingConfig');
const { logPricingChange, logConfigDiff } = require('../lib/pricingAudit');

const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

const auditBase = (req, collegeId, restaurantId) => ({
  adminId: req.user?.id,
  adminEmail: req.user?.email,
  collegeId: collegeId || null,
  restaurantId: restaurantId || null,
});

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const nonNegNum = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 ? n : null; };
const fraction = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null; };

// ───────────────────────────── Colleges / restaurants ───────────────────────
router.get('/colleges', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('colleges').select('id, name, code, is_active').order('name');
    if (error) throw error;
    return res.json({ success: true, colleges: data || [] });
  } catch (e) {
    console.error('[ADMIN-PRICING] GET /colleges:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load colleges' });
  }
});

router.get('/restaurants', async (req, res) => {
  try {
    const collegeId = req.query.collegeId || DEFAULT_COLLEGE_ID;
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('restaurants')
      .select('id, name, is_active, college_id')
      .eq('college_id', collegeId)
      .order('name');
    if (error) throw error;
    return res.json({ success: true, restaurants: data || [] });
  } catch (e) {
    console.error('[ADMIN-PRICING] GET /restaurants:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load restaurants' });
  }
});

// ───────────────────────────── Charge config ────────────────────────────────
router.get('/charge-config', async (req, res) => {
  try {
    const collegeId = req.query.collegeId || DEFAULT_COLLEGE_ID;
    const supabase = getSupabase();
    let { data, error } = await supabase
      .from('charge_config').select('*').eq('college_id', collegeId).maybeSingle();
    if (error) throw error;
    if (!data) {
      // Lazily create the row from defaults so the UI always has something.
      const ins = await supabase.from('charge_config').insert([{ college_id: collegeId }]).select().single();
      data = ins.data;
    }
    return res.json({ success: true, config: data });
  } catch (e) {
    console.error('[ADMIN-PRICING] GET /charge-config:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load charge config' });
  }
});

router.put('/charge-config', async (req, res) => {
  try {
    const {
      collegeId,
      prepaidPercent, platformFee, platformFeeEnabled,
      codPercent, codFlatAmount, codFlatThreshold,
      gstEnabled, gstPercent, gstAppliesTo,
      handlingEnabled, handlingAmount,
      compareMarkupAmount,
      // ── Delivery fee fields (migration 035) ─────────────────────────────
      normalDeliveryFee, roomDeliveryFeeStandard, roomDeliveryFeePremium,
      codAdvanceEnabled,
      platformFeeRef, codAdvanceRef, normalDeliveryFeeRef, roomDeliveryFeeRef,
      reason,
    } = req.body;
    const college = collegeId || DEFAULT_COLLEGE_ID;
    const supabase = getSupabase();

    const { data: existing } = await supabase
      .from('charge_config').select('*').eq('college_id', college).maybeSingle();

    // ── Base patch (pre-migration-035 columns — always safe) ──────────────
    const basePatch = { updated_at: new Date().toISOString(), updated_by: req.user?.id || null };

    if (prepaidPercent != null) { const v = fraction(prepaidPercent); if (v === null) return res.status(400).json({ success: false, message: 'prepaidPercent must be a fraction 0–1 (e.g. 0.03 for 3%)' }); basePatch.prepaid_percent = v; }
    if (platformFee != null) { const v = nonNegNum(platformFee); if (v === null) return res.status(400).json({ success: false, message: 'platformFee must be ≥ 0' }); basePatch.platform_fee = r2(v); }
    if (platformFeeEnabled != null) basePatch.platform_fee_enabled = platformFeeEnabled === true;
    if (codPercent != null) { const v = fraction(codPercent); if (v === null) return res.status(400).json({ success: false, message: 'codPercent must be a fraction 0–1' }); basePatch.cod_percent = v; }
    if (codFlatAmount != null) { const v = nonNegNum(codFlatAmount); if (v === null) return res.status(400).json({ success: false, message: 'codFlatAmount must be ≥ 0' }); basePatch.cod_flat_amount = r2(v); }
    if (codFlatThreshold != null) { const v = nonNegNum(codFlatThreshold); if (v === null) return res.status(400).json({ success: false, message: 'codFlatThreshold must be ≥ 0' }); basePatch.cod_flat_threshold = r2(v); }
    if (gstEnabled != null) basePatch.gst_enabled = gstEnabled === true;
    if (gstPercent != null) { const v = fraction(gstPercent); if (v === null) return res.status(400).json({ success: false, message: 'gstPercent must be a fraction 0–1 (e.g. 0.05 for 5%)' }); basePatch.gst_percent = v; }
    if (gstAppliesTo != null) { if (!['food_subtotal', 'food_plus_charges'].includes(gstAppliesTo)) return res.status(400).json({ success: false, message: 'Invalid gstAppliesTo' }); basePatch.gst_applies_to = gstAppliesTo; }
    if (handlingEnabled != null) basePatch.handling_enabled = handlingEnabled === true;
    if (handlingAmount != null) { const v = nonNegNum(handlingAmount); if (v === null) return res.status(400).json({ success: false, message: 'handlingAmount must be ≥ 0' }); basePatch.handling_amount = r2(v); }
    if (compareMarkupAmount != null) { const v = nonNegNum(compareMarkupAmount); if (v === null) return res.status(400).json({ success: false, message: 'compareMarkupAmount must be ≥ 0' }); basePatch.compare_markup_amount = r2(v); }

    // ── Migration-035 patch (only included when columns are confirmed present)
    // Detection: if `existing` has the column in its returned row, the migration
    // has been applied; otherwise we gracefully skip those fields and warn.
    // For INSERT (no existing row): probe via information_schema below.
    const m035Columns = ['normal_delivery_fee', 'room_delivery_fee_standard', 'room_delivery_fee_premium',
                         'cod_advance_enabled', 'platform_fee_ref', 'cod_advance_ref',
                         'normal_delivery_fee_ref', 'room_delivery_fee_ref'];
    const migration035Applied = existing
      ? m035Columns.some((col) => col in existing)   // at least one new column present in row
      : await (async () => {                          // insert path: check schema via RPC
          try {
            // Query the existing row from any college to detect column presence.
            const { data: anyRow } = await supabase
              .from('charge_config')
              .select('normal_delivery_fee')
              .limit(1);
            // If the query succeeds (even with empty results), the column exists.
            return Array.isArray(anyRow);
          } catch { return false; }
        })();

    const m035Patch = {};
    if (migration035Applied) {
      if (normalDeliveryFee != null)       { const v = nonNegNum(normalDeliveryFee);       if (v === null) return res.status(400).json({ success: false, message: 'normalDeliveryFee must be ≥ 0' });       m035Patch.normal_delivery_fee = r2(v); }
      if (roomDeliveryFeeStandard != null) { const v = nonNegNum(roomDeliveryFeeStandard); if (v === null) return res.status(400).json({ success: false, message: 'roomDeliveryFeeStandard must be ≥ 0' }); m035Patch.room_delivery_fee_standard = r2(v); }
      if (roomDeliveryFeePremium != null)  { const v = nonNegNum(roomDeliveryFeePremium);  if (v === null) return res.status(400).json({ success: false, message: 'roomDeliveryFeePremium must be ≥ 0' });  m035Patch.room_delivery_fee_premium = r2(v); }
      if (codAdvanceEnabled != null)       m035Patch.cod_advance_enabled = codAdvanceEnabled === true;
      if (platformFeeRef != null)        { const v = nonNegNum(platformFeeRef);        if (v === null) return res.status(400).json({ success: false, message: 'platformFeeRef must be ≥ 0' });        m035Patch.platform_fee_ref = r2(v); }
      if (codAdvanceRef != null)         { const v = nonNegNum(codAdvanceRef);         if (v === null) return res.status(400).json({ success: false, message: 'codAdvanceRef must be ≥ 0' });         m035Patch.cod_advance_ref = r2(v); }
      if (normalDeliveryFeeRef != null)  { const v = nonNegNum(normalDeliveryFeeRef);  if (v === null) return res.status(400).json({ success: false, message: 'normalDeliveryFeeRef must be ≥ 0' });  m035Patch.normal_delivery_fee_ref = r2(v); }
      if (roomDeliveryFeeRef != null)    { const v = nonNegNum(roomDeliveryFeeRef);    if (v === null) return res.status(400).json({ success: false, message: 'roomDeliveryFeeRef must be ≥ 0' });    m035Patch.room_delivery_fee_ref = r2(v); }
    }

    const patch = {
      ...basePatch,
      ...m035Patch,
      version: (parseInt(existing?.version, 10) || 1) + 1,
    };

    // Migration-035 not yet applied — warn the admin but still save the base fields.
    const migration035Warning = !migration035Applied
      ? 'Delivery fee and reference-amount columns are not in the database yet. Run migration 035 to unlock them. All other pricing fields were saved successfully.'
      : null;
    if (migration035Warning) {
      console.warn('[ADMIN-PRICING] PUT /charge-config: migration 035 not applied, skipping delivery-fee columns.');
    }

    let saved;
    if (existing) {
      const { data, error } = await supabase.from('charge_config').update(patch).eq('college_id', college).select().single();
      if (error) throw error;
      saved = data;
    } else {
      const { data, error } = await supabase.from('charge_config').insert([{ college_id: college, ...patch }]).select().single();
      if (error) throw error;
      saved = data;
    }

    invalidateCache();

    // If the "other platforms" comparison markup changed, resync the struck-through
    // original_price across the whole college catalog so every card reflects it
    // immediately (markup 0 clears the comparison line entirely).
    let comparisonSynced = null;
    if (existing && Number(existing.compare_markup_amount || 0) !== Number(saved.compare_markup_amount || 0)) {
      comparisonSynced = await resyncComparisonPrices(supabase, college, Number(saved.compare_markup_amount || 0));
      await logPricingChange(supabase, { ...auditBase(req, college), entity: 'charge_config', field: 'compare_markup_amount', operation: 'update', previousValue: existing.compare_markup_amount, newValue: saved.compare_markup_amount, reason });
    }

    // Field-level audit diff across the controllable charges.
    await logConfigDiff(supabase, auditBase(req, college), existing || {}, saved, [
      'prepaid_percent', 'platform_fee', 'platform_fee_enabled',
      'cod_percent', 'cod_flat_amount', 'cod_flat_threshold',
      'gst_enabled', 'gst_percent', 'gst_applies_to',
      'handling_enabled', 'handling_amount',
      'normal_delivery_fee', 'room_delivery_fee_standard', 'room_delivery_fee_premium',
      'cod_advance_enabled',
      'platform_fee_ref', 'cod_advance_ref', 'normal_delivery_fee_ref', 'room_delivery_fee_ref',
    ]);
    // Explicit, clearly-named audit rows for the sensitive GST/handling toggles.
    if (existing && existing.gst_enabled !== saved.gst_enabled) {
      await logPricingChange(supabase, { ...auditBase(req, college), entity: 'gst', field: 'gst_enabled', operation: saved.gst_enabled ? 'enable' : 'disable', previousValue: existing.gst_enabled, newValue: saved.gst_enabled, reason });
    }
    if (existing && existing.handling_enabled !== saved.handling_enabled) {
      await logPricingChange(supabase, { ...auditBase(req, college), entity: 'handling', field: 'handling_enabled', operation: saved.handling_enabled ? 'enable' : 'disable', previousValue: existing.handling_enabled, newValue: saved.handling_enabled, reason });
    }

    return res.json({ success: true, config: saved, comparisonSynced, migration035Warning });
  } catch (e) {
    console.error('[ADMIN-PRICING] PUT /charge-config:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to update charge config' });
  }
});

// ───────────────── "Other platforms" comparison price sync ──────────────────
// Resolve every restaurant id in a college (resilient to an incomplete
// college_id backfill, mirroring resolveTargets' fallbacks).
async function collegeRestaurantIds(supabase, collegeId) {
  let { data } = await supabase.from('restaurants').select('id').eq('college_id', collegeId);
  if (!data || data.length === 0) {
    const nullRes = await supabase.from('restaurants').select('id').is('college_id', null);
    data = nullRes.data || [];
  }
  if (!data || data.length === 0) {
    const allRes = await supabase.from('restaurants').select('id');
    data = allRes.data || [];
  }
  return (data || []).map((r) => r.id);
}

// Set menu_items.original_price = price + markup for every active item in the
// college (markup > 0), or clear it to NULL (markup = 0 → no comparison line).
// Returns the number of items updated.
async function resyncComparisonPrices(supabase, collegeId, markup) {
  const restIds = await collegeRestaurantIds(supabase, collegeId);
  if (!restIds.length) return 0;
  const { data: items } = await supabase
    .from('menu_items').select('id, price').in('restaurant_id', restIds)
    .or('is_active.is.null,is_active.eq.true');
  let updated = 0;
  for (const it of (items || [])) {
    const newOriginal = markup > 0 ? r2(Number(it.price) + markup) : null;
    const { error } = await supabase.from('menu_items').update({ original_price: newOriginal }).eq('id', it.id);
    if (!error) updated += 1;
  }
  return updated;
}

// ─────────────────────── Bulk menu price adjustment ─────────────────────────
async function resolveTargets(supabase, collegeId, scope, restaurantId) {
  if (scope === 'restaurant') {
    if (!restaurantId) return { error: 'restaurantId is required for restaurant scope' };
    const { data, error } = await supabase.from('restaurants').select('id, name').eq('id', restaurantId);
    if (error) return { error: error.message };
    if (!data || data.length === 0) return { error: 'Restaurant not found' };
    return await attachItems(supabase, data);
  }

  // College scope: restaurants whose college_id matches. Resilient to an
  // incomplete college_id backfill — if none match, fall back to restaurants
  // with no college assigned, and finally to ALL restaurants (single-campus).
  let { data: restaurants, error } = await supabase
    .from('restaurants').select('id, name').eq('college_id', collegeId);
  if (error) return { error: error.message };
  if (!restaurants || restaurants.length === 0) {
    const nullRes = await supabase.from('restaurants').select('id, name').is('college_id', null);
    restaurants = nullRes.data || [];
  }
  if (!restaurants || restaurants.length === 0) {
    // "All restaurants" fallback is ONLY safe on a genuinely single-campus
    // system. With multiple active colleges, applying a college-scoped price
    // change to every restaurant would leak into other colleges — which NIVA
    // must never do. Refuse instead and tell the admin to assign restaurants.
    const { count: activeColleges } = await supabase
      .from('colleges').select('id', { count: 'exact', head: true }).eq('is_active', true);
    if ((activeColleges || 0) > 1) {
      return { error: 'No restaurants are assigned to the selected college. Assign restaurants to this college before applying a price change.' };
    }
    const allRes = await supabase.from('restaurants').select('id, name');
    restaurants = allRes.data || [];
  }
  if (!restaurants || restaurants.length === 0) return { error: 'No restaurants found for the selected scope' };
  return await attachItems(supabase, restaurants);
}

async function attachItems(supabase, restaurants) {
  const restIds = restaurants.map((r) => r.id);
  // Include items where is_active is true OR NULL (legacy rows); exclude only
  // explicitly inactive ones. NOTE: `.neq('is_active', false)` does NOT work for
  // this — in Postgres `NULL <> false` is NULL, so it drops every NULL row. The
  // explicit OR below is the only correct way to keep NULL + true and drop false.
  const { data: items, error: iErr } = await supabase
    .from('menu_items')
    .select('id, name, price, base_price, restaurant_id, is_active')
    .in('restaurant_id', restIds)
    .or('is_active.is.null,is_active.eq.true');
  if (iErr) return { error: iErr.message };
  return { restaurants, items: items || [] };
}

function buildPreviewRows(restaurants, items, adjustmentType, amount) {
  const restById = new Map(restaurants.map((r) => [r.id, r.name]));
  const rows = [];
  let totalOriginal = 0, totalNew = 0, invalidCount = 0;
  for (const it of items) {
    const base = it.base_price != null ? Number(it.base_price) : Number(it.price);
    const newPrice = pricing.computeEffectivePrice(base, { adjustmentType, amount });
    totalOriginal = r2(totalOriginal + base);
    totalNew = r2(totalNew + newPrice);
    if (newPrice <= 0) invalidCount += 1;
    rows.push({
      restaurantId: it.restaurant_id,
      restaurant: restById.get(it.restaurant_id) || '—',
      productId: it.id,
      product: it.name,
      originalPrice: r2(base),
      adjustment: r2(newPrice - base),
      newPrice,
    });
  }
  const affectedRestaurants = new Set(items.map((i) => i.restaurant_id)).size;
  return {
    rows,
    summary: {
      affectedRestaurants,
      affectedProducts: items.length,
      totalOriginal,
      totalNew,
      totalAdjustment: r2(totalNew - totalOriginal),
      invalidCount,
    },
  };
}

router.post('/menu-adjustment/preview', async (req, res) => {
  try {
    const { collegeId, scope, restaurantId, adjustmentType, amount } = req.body;
    const college = collegeId || DEFAULT_COLLEGE_ID;
    if (!['college', 'restaurant'].includes(scope)) return res.status(400).json({ success: false, message: 'scope must be college or restaurant' });
    if (!pricing.ADJUSTMENT_TYPES.includes(adjustmentType)) return res.status(400).json({ success: false, message: 'Invalid adjustmentType' });
    const amt = nonNegNum(amount);
    if (amt === null || amt <= 0) return res.status(400).json({ success: false, message: 'amount must be a positive number' });

    const supabase = getSupabase();
    const t = await resolveTargets(supabase, college, scope, restaurantId);
    if (t.error) return res.status(400).json({ success: false, message: t.error });

    const { rows, summary } = buildPreviewRows(t.restaurants, t.items, adjustmentType, amt);
    // Cap the row payload; the summary always reflects the full set.
    return res.json({ success: true, summary, rows: rows.slice(0, 500), truncated: rows.length > 500 });
  } catch (e) {
    console.error('[ADMIN-PRICING] POST /menu-adjustment/preview:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to build preview' });
  }
});

router.post('/menu-adjustment/apply', async (req, res) => {
  try {
    const { collegeId, scope, restaurantId, adjustmentType, amount, reason } = req.body;
    const college = collegeId || DEFAULT_COLLEGE_ID;
    if (!['college', 'restaurant'].includes(scope)) return res.status(400).json({ success: false, message: 'scope must be college or restaurant' });
    if (!pricing.ADJUSTMENT_TYPES.includes(adjustmentType)) return res.status(400).json({ success: false, message: 'Invalid adjustmentType' });
    const amt = nonNegNum(amount);
    if (amt === null || amt <= 0) return res.status(400).json({ success: false, message: 'amount must be a positive number' });

    const supabase = getSupabase();
    const t = await resolveTargets(supabase, college, scope, restaurantId);
    if (t.error) return res.status(400).json({ success: false, message: t.error });

    const { rows, summary } = buildPreviewRows(t.restaurants, t.items, adjustmentType, amt);

    // "Other platforms" comparison markup — the struck-through original_price is
    // kept as price + markup on every price change (0 = no comparison line).
    const chargeCfg = await loadChargeConfig(college);
    const compareMarkup = Number(chargeCfg.compare_markup_amount || 0);

    // Apply: preserve base_price (set once) and write the recomputed effective
    // price. Recomputing from base guarantees non-compounding + idempotency.
    //
    // Items that would fall to ≤ ₹0 are SKIPPED (their current price is left
    // untouched) rather than blocking the entire batch — a single edge-case or
    // bad-data item must not prevent a legitimate campus-wide change. We never
    // write a ≤0 price, and the skipped items are reported back to the admin.
    let updated = 0;
    const skippedItems = [];
    for (const it of t.items) {
      const base = it.base_price != null ? Number(it.base_price) : Number(it.price);
      const newPrice = pricing.computeEffectivePrice(base, { adjustmentType, amount: amt });
      if (newPrice <= 0) {
        skippedItems.push({ id: it.id, name: it.name, base_price: r2(base) });
        continue;
      }
      const patch = { price: newPrice };
      if (it.base_price == null) patch.base_price = r2(base); // preserve original once
      // Keep the struck-through "other platforms" price in sync with the new
      // selling price (null when no markup is configured).
      patch.original_price = compareMarkup > 0 ? r2(newPrice + compareMarkup) : null;
      const { error: uErr } = await supabase.from('menu_items').update(patch).eq('id', it.id);
      if (!uErr) updated += 1;
    }

    // If every target would go ≤ ₹0 there is nothing valid to apply.
    if (updated === 0) {
      return res.status(400).json({
        success: false,
        message: `This adjustment would make all ${skippedItems.length} matching item(s) ₹0 or less. Reduce the amount.`,
        error_code: 'INVALID_RESULT_PRICE',
      });
    }

    // Supersede any prior active adjustment with the exact same scope target, so
    // the history shows one active record per target rather than a growing list.
    let supersede = supabase.from('menu_price_adjustments')
      .update({ is_active: false, deactivated_at: new Date().toISOString() })
      .eq('college_id', college).eq('scope', scope).eq('is_active', true);
    supersede = scope === 'restaurant'
      ? supersede.eq('restaurant_id', restaurantId)
      : supersede.is('restaurant_id', null);
    await supersede;

    const { data: record, error: recErr } = await supabase
      .from('menu_price_adjustments')
      .insert([{
        college_id: college,
        restaurant_id: scope === 'restaurant' ? restaurantId : null,
        scope,
        adjustment_type: adjustmentType,
        amount: r2(amt),
        affected_count: updated,
        reason: reason || null,
        created_by: req.user?.id || null,
      }])
      .select().single();
    if (recErr) throw recErr;

    invalidateCache();
    await logPricingChange(supabase, {
      ...auditBase(req, college, scope === 'restaurant' ? restaurantId : null),
      entity: 'menu_bulk', field: adjustmentType, operation: 'apply',
      newValue: `${adjustmentType} ${amt} → ${updated} items across ${summary.affectedRestaurants} restaurant(s)`,
      reason,
    });

    return res.json({
      success: true,
      adjustment: record,
      summary: { ...summary, updated, skipped: skippedItems.length },
      skippedItems,
    });
  } catch (e) {
    console.error('[ADMIN-PRICING] POST /menu-adjustment/apply:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to apply adjustment' });
  }
});

router.get('/menu-adjustments', async (req, res) => {
  try {
    const collegeId = req.query.collegeId || DEFAULT_COLLEGE_ID;
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('menu_price_adjustments')
      .select('*')
      .eq('college_id', collegeId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;

    // Attach restaurant names for display.
    const restIds = [...new Set((data || []).map((a) => a.restaurant_id).filter(Boolean))];
    let nameById = {};
    if (restIds.length) {
      const { data: rests } = await supabase.from('restaurants').select('id, name').in('id', restIds);
      nameById = Object.fromEntries((rests || []).map((r) => [r.id, r.name]));
    }
    const adjustments = (data || []).map((a) => ({ ...a, restaurant_name: a.restaurant_id ? (nameById[a.restaurant_id] || '—') : 'All restaurants' }));
    return res.json({ success: true, adjustments });
  } catch (e) {
    console.error('[ADMIN-PRICING] GET /menu-adjustments:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load adjustments' });
  }
});

router.post('/menu-adjustment/:id/reset', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();
    const { data: adj, error: fErr } = await supabase
      .from('menu_price_adjustments').select('*').eq('id', id).maybeSingle();
    if (fErr) throw fErr;
    if (!adj) return res.status(404).json({ success: false, message: 'Adjustment not found' });

    // Restore effective price = base price for the adjustment's scope.
    let restQ = supabase.from('restaurants').select('id').eq('college_id', adj.college_id);
    if (adj.scope === 'restaurant') restQ = restQ.eq('id', adj.restaurant_id);
    const { data: rests } = await restQ;
    const restIds = (rests || []).map((r) => r.id);

    // Comparison markup so the struck-through original_price follows the
    // restored base price too.
    const chargeCfg = await loadChargeConfig(adj.college_id);
    const compareMarkup = Number(chargeCfg.compare_markup_amount || 0);

    let restored = 0;
    if (restIds.length) {
      const { data: items } = await supabase
        .from('menu_items').select('id, price, base_price').in('restaurant_id', restIds)
        .or('is_active.is.null,is_active.eq.true');
      for (const it of (items || [])) {
        if (it.base_price != null && Number(it.base_price) !== Number(it.price)) {
          const patch = { price: r2(it.base_price) };
          patch.original_price = compareMarkup > 0 ? r2(Number(it.base_price) + compareMarkup) : null;
          const { error: uErr } = await supabase.from('menu_items').update(patch).eq('id', it.id);
          if (!uErr) restored += 1;
        }
      }
    }

    await supabase.from('menu_price_adjustments')
      .update({ is_active: false, deactivated_at: new Date().toISOString() }).eq('id', id);

    invalidateCache();
    await logPricingChange(supabase, {
      ...auditBase(req, adj.college_id, adj.restaurant_id),
      entity: 'menu_bulk', field: adj.adjustment_type, operation: 'reset',
      newValue: `restored ${restored} items to base price`,
    });
    return res.json({ success: true, restored });
  } catch (e) {
    console.error('[ADMIN-PRICING] POST /menu-adjustment/:id/reset:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to reset adjustment' });
  }
});

// ───────────────────────────── Audit history ────────────────────────────────
router.get('/audit', async (req, res) => {
  try {
    const { collegeId } = req.query;
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 500);
    const supabase = getSupabase();
    let q = supabase.from('pricing_audit_log').select('*').order('created_at', { ascending: false }).limit(limit);
    if (collegeId) q = q.eq('college_id', collegeId);
    const { data, error } = await q;
    if (error) throw error;
    return res.json({ success: true, audit: data || [] });
  } catch (e) {
    console.error('[ADMIN-PRICING] GET /audit:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load audit history' });
  }
});

module.exports = router;
