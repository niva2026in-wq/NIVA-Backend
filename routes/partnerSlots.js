/**
 * Partner Slot Registration Router
 *
 * Mounted at /api/partner/slots
 * Lets a delivery partner see upcoming slots for THEIR college and register /
 * cancel registration for the next 7 days.
 *
 * CRITICAL distinction enforced here:
 *   - Registration = commitment to work a slot (a row in partner_slot_registrations).
 *   - Online        = partners.is_online, toggled elsewhere (/api/partner/online-status).
 *   Registering NEVER changes online status and NEVER affects earnings/payouts.
 *
 * Security: partner identity comes from the JWT (never the body). A partner may
 * only register for slots belonging to their own college.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const slotService = require('../lib/slotService');

const router = express.Router();

/**
 * Resolve the partner row from the JWT. Mirrors partnerManagement.resolvePartner
 * (supabase_id first, then phone@partner.com fallback) to stay consistent with
 * the rest of the partner API without importing that large module.
 */
async function resolvePartner(user) {
  const supabase = getSupabase();
  const { data: byId } = await supabase
    .from('partners').select('*').eq('supabase_id', user.id).eq('active', true).maybeSingle();
  if (byId) return byId;

  const email = user.email || '';
  const m = email.match(/^(\d+)@partner\.com$/i);
  if (!m) return null;
  const { data: byPhone } = await supabase
    .from('partners').select('*').eq('phone', m[1]).eq('active', true).maybeSingle();
  if (byPhone && !byPhone.supabase_id) {
    supabase.from('partners').update({ supabase_id: user.id }).eq('id', byPhone.id).then(() => {}).catch(() => {});
  }
  return byPhone || null;
}

router.use(authenticateToken, requireRole('partner'));

// ─── GET /api/partner/slots?days=7 ────────────────────────────────────────────
// Upcoming slots for the partner's college, with counts, this partner's
// registration status, and whether registration is open.
router.get('/', async (req, res) => {
  try {
    const partner = await resolvePartner(req.user);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });

    const collegeId = slotService.resolveCollegeId(partner.college_id);
    const days = Math.min(parseInt(req.query.days, 10) || 7, 14);

    const rows = await slotService.listSlotInstances({ collegeId, days });

    // Which of these is THIS partner registered for?
    const ids = rows.map((r) => r.id);
    let mine = new Set();
    if (ids.length) {
      const supabase = getSupabase();
      const { data: myRegs } = await supabase
        .from('partner_slot_registrations')
        .select('slot_instance_id')
        .eq('partner_id', partner.id)
        .eq('status', 'registered')
        .in('slot_instance_id', ids);
      mine = new Set((myRegs || []).map((r) => r.slot_instance_id));
    }

    // Partner-facing shape — no other partner's personal info is exposed, only counts.
    const slots = rows.map((r) => ({
      id: r.id,
      date: r.date,
      startTs: r.startTs,
      endTs: r.endTs,
      label: r.label,
      college: collegeId,
      registeredMembers: r.registeredCount,
      currentlyOnline: r.onlineCount,
      maxOrders: r.maxOrders,
      confirmedOrders: r.confirmedOrders,
      capacityRemaining: r.availability ? r.availability.capacityRemaining : null,
      isRegistered: mine.has(r.id),
      registrationOpen: r.registrationOpen,
    }));

    return res.json({ success: true, collegeId, slots });
  } catch (err) {
    console.error('[PartnerSlots] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slots' });
  }
});

// ─── GET /api/partner/slots/mine ──────────────────────────────────────────────
router.get('/mine', async (req, res) => {
  try {
    const partner = await resolvePartner(req.user);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    const supabase = getSupabase();
    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from('partner_slot_registrations')
      .select('slot_instance_id, registered_at, slot_instances!inner(id, slot_date, start_ts, end_ts, label, is_active)')
      .eq('partner_id', partner.id)
      .eq('status', 'registered')
      .gte('slot_instances.end_ts', nowIso)
      .order('registered_at', { ascending: false });
    if (error) throw error;
    const slots = (data || []).map((r) => ({
      id: r.slot_instance_id,
      date: r.slot_instances?.slot_date,
      startTs: r.slot_instances?.start_ts,
      endTs: r.slot_instances?.end_ts,
      label: r.slot_instances?.label,
      registeredAt: r.registered_at,
    }));
    return res.json({ success: true, slots });
  } catch (err) {
    console.error('[PartnerSlots] GET /mine error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load your slots' });
  }
});

// ─── POST /api/partner/slots/register ─────────────────────────────────────────
// Body: { slotInstanceIds: string[] }  (single or multiple)
// Validates college ownership + registration window; dedupes via unique upsert.
router.post('/register', async (req, res) => {
  try {
    const partner = await resolvePartner(req.user);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });

    const ids = normalizeIds(req.body);
    if (!ids.length) return res.status(400).json({ success: false, message: 'slotInstanceIds (array) required' });

    const partnerCollege = slotService.resolveCollegeId(partner.college_id);
    const supabase = getSupabase();

    // Load the instances + their templates (for the reg window).
    const { data: instances, error: instErr } = await supabase
      .from('slot_instances')
      .select('id, college_id, start_ts, is_active, template_id')
      .in('id', ids);
    if (instErr) throw instErr;

    const templateIds = [...new Set((instances || []).map((i) => i.template_id).filter(Boolean))];
    const tmplMap = new Map();
    if (templateIds.length) {
      const { data: tmpls } = await supabase
        .from('slot_templates')
        .select('id, reg_open_minutes_before, reg_close_minutes_before')
        .in('id', templateIds);
      (tmpls || []).forEach((t) => tmplMap.set(t.id, t));
    }

    const now = Date.now();
    const results = [];
    const toInsert = [];

    for (const id of ids) {
      const inst = (instances || []).find((i) => i.id === id);
      if (!inst) { results.push({ id, ok: false, reason: 'not_found' }); continue; }
      if (inst.is_active === false) { results.push({ id, ok: false, reason: 'slot_inactive' }); continue; }

      // College ownership — partners cannot register for another college's slots.
      if (slotService.resolveCollegeId(inst.college_id) !== partnerCollege) {
        results.push({ id, ok: false, reason: 'wrong_college' }); continue;
      }

      const tmpl = inst.template_id ? tmplMap.get(inst.template_id) : null;
      const regOpen = slotService.isRegistrationOpen({
        startTs: inst.start_ts, now,
        regOpenMinutesBefore: tmpl ? tmpl.reg_open_minutes_before : slotService.DEFAULT_REG_OPEN_MIN_BEFORE,
        regCloseMinutesBefore: tmpl ? tmpl.reg_close_minutes_before : slotService.DEFAULT_REG_CLOSE_MIN_BEFORE,
      });
      if (!regOpen) { results.push({ id, ok: false, reason: 'registration_closed' }); continue; }

      toInsert.push({
        slot_instance_id: id,
        partner_id: partner.id,
        college_id: partnerCollege,
        status: 'registered',
        registered_at: new Date().toISOString(),
        cancelled_at: null,
      });
      results.push({ id, ok: true });
    }

    // Upsert on the unique (slot_instance_id, partner_id) — dedupes duplicate
    // registrations and flips a previously cancelled row back to 'registered'.
    if (toInsert.length) {
      const { error: upErr } = await supabase
        .from('partner_slot_registrations')
        .upsert(toInsert, { onConflict: 'slot_instance_id,partner_id' });
      if (upErr) throw upErr;
    }

    const registered = results.filter((r) => r.ok).map((r) => r.id);
    return res.json({
      success: true,
      registered,
      results,
      message: registered.length
        ? `Registered for ${registered.length} slot(s).`
        : 'No slots were registered.',
    });
  } catch (err) {
    console.error('[PartnerSlots] POST /register error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to register for slots' });
  }
});

// ─── POST /api/partner/slots/cancel ───────────────────────────────────────────
// Body: { slotInstanceIds: string[] }. Cancels where the slot has not started.
router.post('/cancel', async (req, res) => {
  try {
    const partner = await resolvePartner(req.user);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });

    const ids = normalizeIds(req.body);
    if (!ids.length) return res.status(400).json({ success: false, message: 'slotInstanceIds (array) required' });

    const supabase = getSupabase();
    // Only allow cancelling slots that have not yet started.
    const { data: instances } = await supabase
      .from('slot_instances').select('id, start_ts').in('id', ids);
    const nowIso = new Date().toISOString();
    const cancellable = (instances || []).filter((i) => i.start_ts > nowIso).map((i) => i.id);

    if (!cancellable.length) {
      return res.status(409).json({ success: false, message: 'These slots have already started and cannot be cancelled.' });
    }

    const { error } = await supabase
      .from('partner_slot_registrations')
      .update({ status: 'cancelled', cancelled_at: nowIso })
      .eq('partner_id', partner.id)
      .in('slot_instance_id', cancellable)
      .eq('status', 'registered');
    if (error) throw error;

    return res.json({ success: true, cancelled: cancellable });
  } catch (err) {
    console.error('[PartnerSlots] POST /cancel error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to cancel registration' });
  }
});

function normalizeIds(body) {
  if (!body) return [];
  if (Array.isArray(body.slotInstanceIds)) return [...new Set(body.slotInstanceIds.filter(Boolean))];
  if (body.slotInstanceId) return [body.slotInstanceId];
  return [];
}

module.exports = router;
