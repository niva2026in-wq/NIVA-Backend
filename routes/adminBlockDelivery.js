/**
 * Admin Block Delivery Router — mounted at /api/admin/block-delivery
 *
 * CRUD + enable/disable for the per-college delivery_blocks pricing config.
 * All routes require the admin role. The service-role client is used for every
 * write (RLS is bypassed), and every mutation is recorded in pricing_audit_log.
 *
 * Deleting a block is only a HARD delete when no historical order references it
 * (orders snapshot the block NAME + charge, so disabling preserves history).
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { invalidateCache, DEFAULT_COLLEGE_ID } = require('../lib/pricingConfig');
const { logPricingChange } = require('../lib/pricingAudit');

const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

const auditBase = (req, collegeId) => ({
  adminId: req.user?.id,
  adminEmail: req.user?.email,
  collegeId: collegeId || null,
});

const toFee = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};

// GET /colleges — list colleges for the dropdown.
router.get('/colleges', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('colleges')
      .select('id, name, code, is_active')
      .order('name', { ascending: true });
    if (error) throw error;
    return res.json({ success: true, colleges: data || [] });
  } catch (e) {
    console.error('[ADMIN-BLOCK] GET /colleges:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load colleges' });
  }
});

// GET /?collegeId=... — list blocks for a college (all, incl. disabled).
router.get('/', async (req, res) => {
  try {
    const collegeId = req.query.collegeId || DEFAULT_COLLEGE_ID;
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('delivery_blocks')
      .select('*')
      .eq('college_id', collegeId)
      .order('sort_order', { ascending: true });
    if (error) throw error;
    return res.json({ success: true, blocks: data || [] });
  } catch (e) {
    console.error('[ADMIN-BLOCK] GET /:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load blocks' });
  }
});

// POST / — create a block.
router.post('/', async (req, res) => {
  try {
    const { collegeId, name, feeUpto, feeAbove, packetThreshold, sortOrder, reason } = req.body;
    if (!collegeId) return res.status(400).json({ success: false, message: 'collegeId is required' });
    if (!name || !String(name).trim()) return res.status(400).json({ success: false, message: 'Block name is required' });
    const fu = toFee(feeUpto);
    const fa = toFee(feeAbove);
    if (fu === null || fa === null) return res.status(400).json({ success: false, message: 'Fees must be valid non-negative numbers' });
    const threshold = parseInt(packetThreshold, 10);
    if (!Number.isFinite(threshold) || threshold < 1) return res.status(400).json({ success: false, message: 'Packet threshold must be at least 1' });

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('delivery_blocks')
      .insert([{
        college_id: collegeId,
        name: String(name).trim(),
        fee_upto: fu,
        fee_above: fa,
        packet_threshold: threshold,
        sort_order: parseInt(sortOrder, 10) || 0,
      }])
      .select()
      .single();
    if (error) {
      if (error.code === '23505') return res.status(409).json({ success: false, message: 'A block with this name already exists for this college' });
      throw error;
    }

    invalidateCache();
    await logPricingChange(supabase, {
      ...auditBase(req, collegeId), entity: 'block', field: data.name,
      operation: 'create', newValue: `≤${threshold}:₹${fu} / >${threshold}:₹${fa}`, reason,
    });
    return res.json({ success: true, block: data });
  } catch (e) {
    console.error('[ADMIN-BLOCK] POST /:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to create block' });
  }
});

// PUT /:id — update a block.
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, feeUpto, feeAbove, packetThreshold, sortOrder, reason } = req.body;
    const supabase = getSupabase();

    const { data: existing, error: fErr } = await supabase
      .from('delivery_blocks').select('*').eq('id', id).maybeSingle();
    if (fErr) throw fErr;
    if (!existing) return res.status(404).json({ success: false, message: 'Block not found' });

    const patch = {};
    if (name != null && String(name).trim()) patch.name = String(name).trim();
    if (feeUpto != null) { const v = toFee(feeUpto); if (v === null) return res.status(400).json({ success: false, message: 'Invalid fee (≤ threshold)' }); patch.fee_upto = v; }
    if (feeAbove != null) { const v = toFee(feeAbove); if (v === null) return res.status(400).json({ success: false, message: 'Invalid fee (> threshold)' }); patch.fee_above = v; }
    if (packetThreshold != null) { const t = parseInt(packetThreshold, 10); if (!Number.isFinite(t) || t < 1) return res.status(400).json({ success: false, message: 'Invalid packet threshold' }); patch.packet_threshold = t; }
    if (sortOrder != null) patch.sort_order = parseInt(sortOrder, 10) || 0;
    patch.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from('delivery_blocks').update(patch).eq('id', id).select().single();
    if (error) {
      if (error.code === '23505') return res.status(409).json({ success: false, message: 'A block with this name already exists for this college' });
      throw error;
    }

    invalidateCache();
    await logPricingChange(supabase, {
      ...auditBase(req, existing.college_id), entity: 'block', field: data.name, operation: 'update',
      previousValue: `≤${existing.packet_threshold}:₹${existing.fee_upto} / >${existing.packet_threshold}:₹${existing.fee_above}`,
      newValue: `≤${data.packet_threshold}:₹${data.fee_upto} / >${data.packet_threshold}:₹${data.fee_above}`, reason,
    });
    return res.json({ success: true, block: data });
  } catch (e) {
    console.error('[ADMIN-BLOCK] PUT /:id:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to update block' });
  }
});

// PATCH /:id/toggle — enable/disable a block.
router.patch('/:id/toggle', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();
    const { data: existing, error: fErr } = await supabase
      .from('delivery_blocks').select('*').eq('id', id).maybeSingle();
    if (fErr) throw fErr;
    if (!existing) return res.status(404).json({ success: false, message: 'Block not found' });

    const nextActive = !existing.is_active;
    const { data, error } = await supabase
      .from('delivery_blocks')
      .update({ is_active: nextActive, updated_at: new Date().toISOString() })
      .eq('id', id).select().single();
    if (error) throw error;

    invalidateCache();
    await logPricingChange(supabase, {
      ...auditBase(req, existing.college_id), entity: 'block', field: data.name,
      operation: nextActive ? 'enable' : 'disable',
      previousValue: existing.is_active ? 'active' : 'inactive',
      newValue: nextActive ? 'active' : 'inactive',
    });
    return res.json({ success: true, block: data });
  } catch (e) {
    console.error('[ADMIN-BLOCK] PATCH /:id/toggle:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to toggle block' });
  }
});

// DELETE /:id — hard delete ONLY when no order references the block; else disable.
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();
    const { data: existing, error: fErr } = await supabase
      .from('delivery_blocks').select('*').eq('id', id).maybeSingle();
    if (fErr) throw fErr;
    if (!existing) return res.status(404).json({ success: false, message: 'Block not found' });

    // Historical orders snapshot the block NAME. If any order used this block,
    // disable instead of deleting so order history stays intact.
    const { count, error: cErr } = await supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('delivery_block', existing.name);
    if (cErr) throw cErr;

    if ((count || 0) > 0) {
      await supabase.from('delivery_blocks')
        .update({ is_active: false, updated_at: new Date().toISOString() }).eq('id', id);
      invalidateCache();
      await logPricingChange(supabase, {
        ...auditBase(req, existing.college_id), entity: 'block', field: existing.name,
        operation: 'disable', newValue: 'inactive (delete blocked — order history exists)',
      });
      return res.json({ success: true, deleted: false, disabled: true, message: `"${existing.name}" has order history, so it was disabled instead of deleted to preserve records.` });
    }

    const { error: dErr } = await supabase.from('delivery_blocks').delete().eq('id', id);
    if (dErr) throw dErr;
    invalidateCache();
    await logPricingChange(supabase, {
      ...auditBase(req, existing.college_id), entity: 'block', field: existing.name, operation: 'delete',
    });
    return res.json({ success: true, deleted: true, message: `Block "${existing.name}" deleted.` });
  } catch (e) {
    console.error('[ADMIN-BLOCK] DELETE /:id:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to delete block' });
  }
});

// ─── Room Delivery toggle (per-college) ──────────────────────────────────────
// GET  /room-delivery?collegeId=  — current room_delivery_enabled status
// PATCH /:collegeId/room-delivery — toggle or explicitly set room_delivery_enabled

router.get('/room-delivery', async (req, res) => {
  try {
    const collegeId = req.query.collegeId || DEFAULT_COLLEGE_ID;
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('charge_config')
      .select('college_id, room_delivery_enabled')
      .eq('college_id', collegeId)
      .maybeSingle();
    if (error) throw error;
    // Default true when the column hasn't been migrated yet
    const enabled = data ? data.room_delivery_enabled !== false : true;
    return res.json({ success: true, collegeId, room_delivery_enabled: enabled });
  } catch (e) {
    console.error('[ADMIN-BLOCK] GET /room-delivery:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load room delivery status' });
  }
});

router.patch('/:collegeId/room-delivery', async (req, res) => {
  try {
    const { collegeId } = req.params;
    if (!collegeId) return res.status(400).json({ success: false, message: 'collegeId is required' });

    const { enabled, reason } = req.body;
    // If `enabled` is explicitly provided use it; otherwise TOGGLE the current state.
    const supabase = getSupabase();
    let nextEnabled;
    if (typeof enabled === 'boolean') {
      nextEnabled = enabled;
    } else {
      const { data: existing } = await supabase
        .from('charge_config')
        .select('room_delivery_enabled')
        .eq('college_id', collegeId)
        .maybeSingle();
      nextEnabled = existing ? !(existing.room_delivery_enabled !== false) : false;
    }

    // Upsert so it works even if the charge_config row predates migration 040.
    const { error } = await supabase
      .from('charge_config')
      .upsert({ college_id: collegeId, room_delivery_enabled: nextEnabled, updated_at: new Date().toISOString() }, { onConflict: 'college_id' });
    if (error) throw error;

    invalidateCache();
    await logPricingChange(supabase, {
      adminId: req.user?.id,
      adminEmail: req.user?.email,
      collegeId,
      entity: 'room_delivery',
      field: 'room_delivery_enabled',
      operation: nextEnabled ? 'enable' : 'disable',
      previousValue: String(!nextEnabled),
      newValue: String(nextEnabled),
      reason: reason || null,
    });

    return res.json({ success: true, college_id: collegeId, room_delivery_enabled: nextEnabled });
  } catch (e) {
    console.error('[ADMIN-BLOCK] PATCH /:collegeId/room-delivery:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to update room delivery status' });
  }
});

module.exports = router;
