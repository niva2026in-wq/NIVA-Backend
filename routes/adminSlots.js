/**
 * Admin Slot Management Router
 *
 * Mounted at /api/admin/slots
 * Centralized, college-specific slot configuration + statistics.
 *
 * All routes require the 'admin' role. The backend owns every decision; the
 * service-role Supabase client bypasses RLS. College scoping is explicit on
 * every query so one college's config can never leak into another's.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const slotService = require('../lib/slotService');

const router = express.Router();

// All admin slot routes require admin auth.
router.use(authenticateToken, requireRole('admin'));

// ─── GET /colleges ───────────────────────────────────────────────────────────
// College list for the admin college selector.
router.get('/colleges', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('colleges')
      .select('id, name, code, is_active')
      .order('name', { ascending: true });
    if (error) throw error;
    return res.json({ success: true, colleges: data || [] });
  } catch (err) {
    console.error('[AdminSlots] GET /colleges error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load colleges' });
  }
});

// ─── GET /templates?collegeId= ────────────────────────────────────────────────
router.get('/templates', async (req, res) => {
  try {
    const collegeId = slotService.resolveCollegeId(req.query.collegeId);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('slot_templates')
      .select('*')
      .eq('college_id', collegeId)
      .order('start_time', { ascending: true });
    if (error) throw error;
    return res.json({ success: true, templates: data || [] });
  } catch (err) {
    console.error('[AdminSlots] GET /templates error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slot templates' });
  }
});

/**
 * Validate a candidate template against existing ACTIVE templates of the same
 * college, rejecting windows that overlap in a way that would create booking
 * ambiguity. Returns a conflict descriptor or null.
 */
async function findOverlapConflict(supabase, collegeId, candidate, excludeId = null) {
  const { data: existing, error } = await supabase
    .from('slot_templates')
    .select('id, label, start_time, end_time, recurrence, days_of_week, specific_date')
    .eq('college_id', collegeId)
    .eq('is_active', true);
  if (error) throw error;

  const cStart = slotService.timeToMinutes(candidate.start_time);
  const cEnd = slotService.timeToMinutes(candidate.end_time);

  for (const e of existing || []) {
    if (excludeId && e.id === excludeId) continue;

    const eStart = slotService.timeToMinutes(e.start_time);
    const eEnd = slotService.timeToMinutes(e.end_time);
    const timeOverlap = slotService.windowsOverlap(
      { startMin: cStart, endMin: cEnd },
      { startMin: eStart, endMin: eEnd }
    );
    if (!timeOverlap) continue;

    // Decide whether the two recurrences can land on the same calendar day.
    const dayClash = recurrencesCanCoincide(candidate, e);
    if (dayClash) {
      return {
        id: e.id,
        label: e.label,
        start_time: e.start_time,
        end_time: e.end_time,
        recurrence: e.recurrence,
      };
    }
  }
  return null;
}

/** Can two recurrence specs apply to the same day? (pure-ish helper) */
function recurrencesCanCoincide(a, b) {
  // 'none' one-offs clash only on the same specific_date
  if (a.recurrence === 'none' && b.recurrence === 'none') {
    return a.specific_date && b.specific_date && a.specific_date === b.specific_date;
  }
  if (a.recurrence === 'none' || b.recurrence === 'none') {
    // a one-off vs recurring: assume potential clash (conservative) unless the
    // recurring one is weekly and clearly excludes that weekday — we keep it
    // conservative and flag it so the admin resolves the ambiguity.
    return true;
  }
  if (a.recurrence === 'daily' || b.recurrence === 'daily') return true;
  // both weekly → clash only if they share a weekday (empty days = every day)
  const ad = a.days_of_week && a.days_of_week.length ? a.days_of_week : [0, 1, 2, 3, 4, 5, 6];
  const bd = b.days_of_week && b.days_of_week.length ? b.days_of_week : [0, 1, 2, 3, 4, 5, 6];
  return ad.some((d) => bd.includes(d));
}

function validateTemplateBody(body) {
  const errors = [];
  if (!body.start_time || !/^\d{1,2}:\d{2}/.test(body.start_time)) errors.push('start_time (HH:MM) required');
  if (!body.end_time || !/^\d{1,2}:\d{2}/.test(body.end_time)) errors.push('end_time (HH:MM) required');
  if (body.start_time && body.end_time &&
      slotService.timeToMinutes(body.end_time) <= slotService.timeToMinutes(body.start_time)) {
    errors.push('end_time must be after start_time');
  }
  const rec = body.recurrence || 'daily';
  if (!['daily', 'weekly', 'none'].includes(rec)) errors.push('recurrence must be daily|weekly|none');
  if (rec === 'none' && !body.specific_date) errors.push('specific_date required for one-off slots');
  if (body.max_orders != null && (!Number.isInteger(body.max_orders) || body.max_orders < 0)) {
    errors.push('max_orders must be a non-negative integer or null');
  }
  return errors;
}

// ─── POST /templates ───────────────────────────────────────────────────────── create slot
router.post('/templates', async (req, res) => {
  try {
    const collegeId = slotService.resolveCollegeId(req.body.collegeId || req.body.college_id);
    const errors = validateTemplateBody(req.body);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join('; ') });

    const supabase = getSupabase();
    const candidate = {
      start_time: req.body.start_time,
      end_time: req.body.end_time,
      recurrence: req.body.recurrence || 'daily',
      days_of_week: req.body.days_of_week || null,
      specific_date: req.body.specific_date || null,
    };

    const conflict = await findOverlapConflict(supabase, collegeId, candidate);
    if (conflict) {
      return res.status(409).json({
        success: false,
        error_code: 'SLOT_OVERLAP',
        message: `This window overlaps an existing active slot (${conflict.label || conflict.start_time + '–' + conflict.end_time}). Adjust the times or deactivate the other slot first.`,
        conflict,
      });
    }

    const insert = {
      college_id: collegeId,
      label: req.body.label || null,
      start_time: req.body.start_time,
      end_time: req.body.end_time,
      timezone: req.body.timezone || 'Asia/Kolkata',
      recurrence: candidate.recurrence,
      days_of_week: candidate.days_of_week,
      specific_date: candidate.specific_date,
      max_orders: req.body.max_orders ?? null,
      reg_open_minutes_before: req.body.reg_open_minutes_before ?? slotService.DEFAULT_REG_OPEN_MIN_BEFORE,
      reg_close_minutes_before: req.body.reg_close_minutes_before ?? slotService.DEFAULT_REG_CLOSE_MIN_BEFORE,
      booking_close_minutes_before: req.body.booking_close_minutes_before ?? slotService.DEFAULT_BOOKING_CLOSE_MIN_BEFORE,
      is_active: req.body.is_active !== false,
      created_by: req.user?.id || null,
    };

    const { data, error } = await supabase.from('slot_templates').insert([insert]).select().single();
    if (error) {
      if (error.code === '23505') {
        return res.status(409).json({ success: false, error_code: 'DUPLICATE_SLOT', message: 'An identical slot already exists for this college.' });
      }
      throw error;
    }

    // Materialize the next 7 days of instances immediately so the slot is usable now.
    await slotService.ensureInstances(collegeId, 7);

    return res.status(201).json({ success: true, template: data });
  } catch (err) {
    console.error('[AdminSlots] POST /templates error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to create slot' });
  }
});

// ─── PUT /templates/:id ──────────────────────────────────────────────────────── edit slot
router.put('/templates/:id', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data: current, error: curErr } = await supabase
      .from('slot_templates').select('*').eq('id', req.params.id).single();
    if (curErr || !current) return res.status(404).json({ success: false, message: 'Slot not found' });

    const merged = {
      start_time: req.body.start_time ?? current.start_time,
      end_time: req.body.end_time ?? current.end_time,
      recurrence: req.body.recurrence ?? current.recurrence,
      days_of_week: req.body.days_of_week ?? current.days_of_week,
      specific_date: req.body.specific_date ?? current.specific_date,
      max_orders: req.body.max_orders !== undefined ? req.body.max_orders : current.max_orders,
    };
    const errors = validateTemplateBody(merged);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join('; ') });

    const conflict = await findOverlapConflict(supabase, current.college_id, merged, current.id);
    if (conflict) {
      return res.status(409).json({
        success: false, error_code: 'SLOT_OVERLAP',
        message: `These times overlap another active slot (${conflict.label || conflict.start_time}). Adjust before saving.`,
        conflict,
      });
    }

    const updates = {
      ...('label' in req.body ? { label: req.body.label } : {}),
      start_time: merged.start_time,
      end_time: merged.end_time,
      recurrence: merged.recurrence,
      days_of_week: merged.days_of_week,
      specific_date: merged.specific_date,
      max_orders: merged.max_orders,
      ...(req.body.reg_open_minutes_before != null ? { reg_open_minutes_before: req.body.reg_open_minutes_before } : {}),
      ...(req.body.reg_close_minutes_before != null ? { reg_close_minutes_before: req.body.reg_close_minutes_before } : {}),
      ...(req.body.booking_close_minutes_before != null ? { booking_close_minutes_before: req.body.booking_close_minutes_before } : {}),
    };

    const { data, error } = await supabase
      .from('slot_templates').update(updates).eq('id', current.id).select().single();
    if (error) throw error;

    // Future instances: refresh capacity/label snapshot for NOT-yet-started instances
    // only. Historical and in-progress instances (and their orders) are untouched.
    await supabase
      .from('slot_instances')
      .update({ max_orders: merged.max_orders })
      .eq('template_id', current.id)
      .gt('start_ts', new Date().toISOString());

    await slotService.ensureInstances(current.college_id, 7);
    return res.json({ success: true, template: data });
  } catch (err) {
    console.error('[AdminSlots] PUT /templates/:id error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to update slot' });
  }
});

// ─── PATCH /templates/:id/active ─────────────────────────────────────────────── activate/deactivate
router.patch('/templates/:id/active', async (req, res) => {
  try {
    const { is_active } = req.body;
    if (typeof is_active !== 'boolean') {
      return res.status(400).json({ success: false, message: 'is_active (boolean) required' });
    }
    const supabase = getSupabase();

    // Deactivation impact: count future instances + their registrations/orders.
    if (is_active === false) {
      const impact = await templateImpact(supabase, req.params.id);
      if ((impact.futureOrders > 0 || impact.futureRegistrations > 0) && req.body.confirm !== true) {
        return res.status(409).json({
          success: false, error_code: 'IMPACT_CONFIRM_REQUIRED',
          message: `Deactivating this slot affects ${impact.futureRegistrations} partner registration(s) and ${impact.futureOrders} booked order(s). Re-send with confirm:true to proceed.`,
          impact,
        });
      }
    }

    const { data, error } = await supabase
      .from('slot_templates').update({ is_active }).eq('id', req.params.id).select().single();
    if (error) throw error;

    const nowIso = new Date().toISOString();
    if (is_active === false) {
      // Deactivate ONLY future instances; never touch started/historical ones.
      await supabase.from('slot_instances')
        .update({ is_active: false, updated_at: nowIso })
        .eq('template_id', req.params.id)
        .gt('start_ts', nowIso);
    } else {
      // Re-activate future instances that were deactivated with the template.
      // (generate_slot_instances uses ON CONFLICT DO NOTHING, so it would not
      // flip an existing deactivated row back on — do it explicitly first.)
      await supabase.from('slot_instances')
        .update({ is_active: true, updated_at: nowIso })
        .eq('template_id', req.params.id)
        .gt('start_ts', nowIso);
      await slotService.ensureInstances(data.college_id, 7);
    }
    return res.json({ success: true, template: data });
  } catch (err) {
    console.error('[AdminSlots] PATCH /templates/:id/active error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to change slot status' });
  }
});

// ─── DELETE /templates/:id ─────────────────────────────────────────────────────
// Requires ?force=true when future registrations/orders exist (impact shown first).
//
// ROOT-CAUSE FIX (requirement §1): a slot's visibility everywhere (Partner App,
// Restaurant App, Customer site, Admin) comes from its concrete slot_instances,
// NOT the template. Because slot_instances.template_id is ON DELETE SET NULL,
// deleting ONLY the template used to leave the instances behind — active and
// orphaned (template_id = NULL) — so the "deleted" slot kept appearing and
// survived refresh/relogin. We now remove/deactivate the instances in the same
// operation so the deletion is actually persisted across every app.
router.delete('/templates/:id', async (req, res) => {
  try {
    const supabase = getSupabase();
    const nowIso = new Date().toISOString();
    const impact = await templateImpact(supabase, req.params.id);
    const force = req.query.force === 'true';

    const plan = slotService.planTemplateDeletion(impact, force);

    if (plan.action === 'blocked') {
      return res.status(409).json({
        success: false, error_code: plan.error_code, message: plan.message, impact,
      });
    }

    if (plan.action === 'soft') {
      // Has order history → keep rows for the immutable order snapshot, but make
      // the slot vanish from every live view by deactivating the template AND
      // every future instance (started/historical instances stay for records).
      await supabase.from('slot_templates').update({ is_active: false }).eq('id', req.params.id);
      await supabase.from('slot_instances')
        .update({ is_active: false, updated_at: nowIso })
        .eq('template_id', req.params.id)
        .gt('start_ts', nowIso);
      return res.json({ success: true, soft_deleted: true, message: plan.message });
    }

    // plan.action === 'hard' → no orders anywhere. Permanently remove the
    // instances FIRST (this cascades partner_slot_registrations and
    // restaurant_slot_availability via ON DELETE CASCADE), then the template.
    // Nothing is left behind, so the slot cannot reappear on any client.
    await supabase.from('slot_instances').delete().eq('template_id', req.params.id);
    await supabase.from('slot_templates').delete().eq('id', req.params.id);
    return res.json({ success: true, deleted: true, message: plan.message });
  } catch (err) {
    console.error('[AdminSlots] DELETE /templates/:id error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to delete slot' });
  }
});

/** Impact counts for a template: instances + registrations + orders (future vs total). */
async function templateImpact(supabase, templateId) {
  const nowIso = new Date().toISOString();
  const { data: instances } = await supabase
    .from('slot_instances').select('id, start_ts').eq('template_id', templateId);
  const ids = (instances || []).map((i) => i.id);
  const futureIds = (instances || []).filter((i) => i.start_ts > nowIso).map((i) => i.id);

  let totalRegistrations = 0, futureRegistrations = 0, totalOrders = 0, futureOrders = 0;
  if (ids.length) {
    const { count: rc } = await supabase.from('partner_slot_registrations')
      .select('id', { count: 'exact', head: true }).in('slot_instance_id', ids).eq('status', 'registered');
    totalRegistrations = rc || 0;
    const { count: oc } = await supabase.from('orders')
      .select('id', { count: 'exact', head: true }).in('slot_instance_id', ids);
    totalOrders = oc || 0;
  }
  if (futureIds.length) {
    const { count: frc } = await supabase.from('partner_slot_registrations')
      .select('id', { count: 'exact', head: true }).in('slot_instance_id', futureIds).eq('status', 'registered');
    futureRegistrations = frc || 0;
    const { count: foc } = await supabase.from('orders')
      .select('id', { count: 'exact', head: true }).in('slot_instance_id', futureIds);
    futureOrders = foc || 0;
  }
  return { instances: ids.length, totalRegistrations, futureRegistrations, totalOrders, futureOrders };
}

// ─── GET /instances?collegeId=&days= ──────────────────────────────────────────
// Instances enriched with registered/online counts + order counts (stats view).
router.get('/instances', async (req, res) => {
  try {
    const collegeId = slotService.resolveCollegeId(req.query.collegeId);
    const days = Math.min(parseInt(req.query.days, 10) || 7, 31);
    const rows = await slotService.listSlotInstances({ collegeId, days });

    // Attach order counts per instance.
    const ids = rows.map((r) => r.id);
    const orderCounts = await orderCountsByInstance(ids);
    const enriched = rows.map((r) => ({ ...r, orders: orderCounts[r.id] || 0 }));

    return res.json({ success: true, instances: enriched });
  } catch (err) {
    console.error('[AdminSlots] GET /instances error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slot instances' });
  }
});

// ─── GET /stats?collegeId=&days= ──────────────────────────────────────────────
// Slot-wise performance table (College | Slot | Registered | Online | Orders).
router.get('/stats', async (req, res) => {
  try {
    const collegeId = slotService.resolveCollegeId(req.query.collegeId);
    const days = Math.min(parseInt(req.query.days, 10) || 7, 31);
    const rows = await slotService.listSlotInstances({ collegeId, days });
    const ids = rows.map((r) => r.id);
    const orderCounts = await orderCountsByInstance(ids);

    const stats = rows.map((r) => ({
      instanceId: r.id,
      date: r.date,
      slot: r.label,
      registeredPartners: r.registeredCount,
      onlinePartners: r.onlineCount,
      orders: orderCounts[r.id] || 0,
      capacity: r.maxOrders,
      capacityRemaining: r.availability.capacityRemaining,
    }));
    return res.json({ success: true, collegeId, stats });
  } catch (err) {
    console.error('[AdminSlots] GET /stats error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slot stats' });
  }
});

// ─── PATCH /instances/:id/active ──────────────────────────────────────────────
// Deactivate/reactivate a single future instance (with impact guard).
router.patch('/instances/:id/active', async (req, res) => {
  try {
    const { is_active } = req.body;
    if (typeof is_active !== 'boolean') {
      return res.status(400).json({ success: false, message: 'is_active (boolean) required' });
    }
    const supabase = getSupabase();
    const { data: inst } = await supabase.from('slot_instances')
      .select('id, start_ts').eq('id', req.params.id).single();
    if (!inst) return res.status(404).json({ success: false, message: 'Slot instance not found' });
    if (inst.start_ts <= new Date().toISOString()) {
      return res.status(409).json({ success: false, message: 'Cannot modify a slot that has already started.' });
    }

    if (is_active === false && req.body.confirm !== true) {
      const { count: oc } = await supabase.from('orders')
        .select('id', { count: 'exact', head: true }).eq('slot_instance_id', req.params.id);
      const { count: rc } = await supabase.from('partner_slot_registrations')
        .select('id', { count: 'exact', head: true }).eq('slot_instance_id', req.params.id).eq('status', 'registered');
      if ((oc || 0) > 0 || (rc || 0) > 0) {
        return res.status(409).json({
          success: false, error_code: 'IMPACT_CONFIRM_REQUIRED',
          message: `This slot has ${rc || 0} registration(s) and ${oc || 0} order(s). Re-send with confirm:true to deactivate.`,
          impact: { registrations: rc || 0, orders: oc || 0 },
        });
      }
    }

    const { data, error } = await supabase.from('slot_instances')
      .update({ is_active }).eq('id', req.params.id).select().single();
    if (error) throw error;
    return res.json({ success: true, instance: data });
  } catch (err) {
    console.error('[AdminSlots] PATCH /instances/:id/active error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to change instance status' });
  }
});

// ─── GET /instances/:id/partners ──────────────────────────────────────────────
// Registered partners for a slot instance (admin operational view).
router.get('/instances/:id/partners', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('partner_slot_registrations')
      .select('partner_id, status, registered_at, partners!inner(name, phone, gender, is_online, active)')
      .eq('slot_instance_id', req.params.id)
      .eq('status', 'registered');
    if (error) throw error;
    const partners = (data || []).map((r) => ({
      id: r.partner_id,
      name: r.partners?.name,
      phone: r.partners?.phone,
      gender: r.partners?.gender,
      isOnline: r.partners?.is_online === true,
      registeredAt: r.registered_at,
    }));
    return res.json({ success: true, partners });
  } catch (err) {
    console.error('[AdminSlots] GET /instances/:id/partners error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slot partners' });
  }
});

/** Count orders grouped by slot_instance_id for a set of ids. */
async function orderCountsByInstance(instanceIds = []) {
  if (!instanceIds.length) return {};
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('orders')
    .select('slot_instance_id')
    .in('slot_instance_id', instanceIds);
  if (error) { console.error('[AdminSlots] orderCountsByInstance error:', error.message); return {}; }
  const counts = {};
  (data || []).forEach((o) => {
    if (!o.slot_instance_id) return;
    counts[o.slot_instance_id] = (counts[o.slot_instance_id] || 0) + 1;
  });
  return counts;
}

module.exports = router;
