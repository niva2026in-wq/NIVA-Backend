/**
 * Restaurant Slot Router
 *
 * Mounted at /api/restaurant-portal/slots
 * Lets a restaurant owner see upcoming slots for their college, turn their own
 * participation in a slot on/off, view slot-wise orders, and see which partners
 * are registered / online for a slot.
 *
 * KEY RULE (requirement §8): restaurant availability is SEPARATE from the admin
 * slot. Turning a slot off here only writes restaurant_slot_availability; it
 * NEVER deactivates the global slot_instance and NEVER removes partner
 * registrations or existing confirmed orders.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole, extractRestaurantId } = require('../middleware/auth');
const slotService = require('../lib/slotService');

const router = express.Router();

router.use(authenticateToken, requireRole('restaurant_owner'), extractRestaurantId);

/** Resolve the restaurant's college id (defaults to SRM AP). */
async function restaurantCollegeId(restaurantId) {
  const supabase = getSupabase();
  const { data } = await supabase.from('restaurants').select('college_id').eq('id', restaurantId).single();
  return slotService.resolveCollegeId(data?.college_id);
}

// status → bucket mapping (preserves existing workflow; purely for grouping UI)
const NEW_STATUSES = ['placed', 'pending'];
const COMPLETED_STATUSES = ['delivered'];
const CANCELLED_STATUSES = ['cancelled', 'rejected'];
const bucketOf = (status) => {
  if (NEW_STATUSES.includes(status)) return 'new';
  if (COMPLETED_STATUSES.includes(status)) return 'completed';
  if (CANCELLED_STATUSES.includes(status)) return 'cancelled';
  return 'active';
};

// ─── GET /api/restaurant-portal/slots?days=7 ──────────────────────────────────
// Upcoming slots for the restaurant's college, with registered/online counts,
// this restaurant's availability, order counts, and remaining capacity.
router.get('/', async (req, res) => {
  try {
    const collegeId = await restaurantCollegeId(req.restaurantId);
    const days = Math.min(parseInt(req.query.days, 10) || 7, 14);
    const rows = await slotService.listSlotInstances({ collegeId, days, restaurantId: req.restaurantId });

    // Order counts for THIS restaurant per instance.
    const ids = rows.map((r) => r.id);
    const counts = await restaurantOrderCounts(req.restaurantId, ids);

    const slots = rows.map((r) => ({
      id: r.id,
      date: r.date,
      startTs: r.startTs,
      endTs: r.endTs,
      label: r.label,
      registeredPartners: r.registeredCount,
      onlinePartners: r.onlineCount,
      restaurantAvailable: r.restaurantAvailable,
      orders: counts[r.id]?.total || 0,
      ordersNew: counts[r.id]?.new || 0,
      ordersActive: counts[r.id]?.active || 0,
      ordersCompleted: counts[r.id]?.completed || 0,
      maxOrders: r.maxOrders,
      capacityRemaining: r.availability.capacityRemaining,
    }));

    return res.json({ success: true, collegeId, slots });
  } catch (err) {
    console.error('[RestaurantSlots] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slots' });
  }
});

// ─── PATCH /api/restaurant-portal/slots/:instanceId/availability ──────────────
// Body: { is_available: boolean }. Turn this restaurant's slot on/off.
router.patch('/:instanceId/availability', async (req, res) => {
  try {
    const { is_available } = req.body;
    if (typeof is_available !== 'boolean') {
      return res.status(400).json({ success: false, message: 'is_available (boolean) required' });
    }
    const supabase = getSupabase();

    // Verify the instance exists and belongs to the restaurant's college.
    const collegeId = await restaurantCollegeId(req.restaurantId);
    const { data: inst } = await supabase
      .from('slot_instances').select('id, college_id, is_active').eq('id', req.params.instanceId).single();
    if (!inst) return res.status(404).json({ success: false, message: 'Slot not found' });
    if (slotService.resolveCollegeId(inst.college_id) !== collegeId) {
      return res.status(403).json({ success: false, message: 'This slot belongs to another college.' });
    }

    const { data, error } = await supabase
      .from('restaurant_slot_availability')
      .upsert(
        {
          slot_instance_id: req.params.instanceId,
          restaurant_id: req.restaurantId,
          college_id: collegeId,
          is_available,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'slot_instance_id,restaurant_id' }
      )
      .select()
      .single();
    if (error) throw error;

    // NOTE: we intentionally do NOT touch slot_instances.is_active here — the
    // admin slot stays active; only this restaurant's participation changed.
    return res.json({ success: true, availability: { slotInstanceId: data.slot_instance_id, isAvailable: data.is_available } });
  } catch (err) {
    console.error('[RestaurantSlots] PATCH /:instanceId/availability error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to update slot availability' });
  }
});

// ─── GET /api/restaurant-portal/slots/:instanceId/orders?filter=all|new|active|completed
router.get('/:instanceId/orders', async (req, res) => {
  try {
    const supabase = getSupabase();
    const filter = (req.query.filter || 'all').toLowerCase();

    const { data: orders, error } = await supabase
      .from('orders')
      .select(
        'id, order_number, customer_name, items, total_amount, status, delivery_type, ' +
        'hostel_type, hostel_name, room_number, delivery_block, block_delivery_charge, ' +
        'slot_label, slot_start_ts, order_mode, assigned_partner_id, partner_name, created_at'
      )
      .eq('restaurant_id', req.restaurantId)
      .eq('slot_instance_id', req.params.instanceId)
      .order('created_at', { ascending: false });
    if (error) throw error;

    const mapped = (orders || []).map((o) => ({
      ...o,
      // Correct delivery-type identification — block is NEVER shown as normal.
      deliveryTypeLabel:
        o.delivery_type === 'room' ? 'Room Delivery'
        : o.delivery_type === 'block' ? `Block Delivery${o.delivery_block ? ' · ' + o.delivery_block : ''}`
        : 'Normal Delivery',
      bucket: bucketOf(o.status),
    }));

    const filtered = filter === 'all' ? mapped : mapped.filter((o) => o.bucket === filter);
    const summary = {
      total: mapped.length,
      new: mapped.filter((o) => o.bucket === 'new').length,
      active: mapped.filter((o) => o.bucket === 'active').length,
      completed: mapped.filter((o) => o.bucket === 'completed').length,
    };
    return res.json({ success: true, orders: filtered, summary });
  } catch (err) {
    console.error('[RestaurantSlots] GET /:instanceId/orders error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slot orders' });
  }
});

// ─── GET /api/restaurant-portal/slots/:instanceId/partners ────────────────────
// Registered partners for operational visibility (name + online + registration).
router.get('/:instanceId/partners', async (req, res) => {
  try {
    const supabase = getSupabase();
    // Authorize: instance must be in the restaurant's college.
    const collegeId = await restaurantCollegeId(req.restaurantId);
    const { data: inst } = await supabase
      .from('slot_instances').select('college_id').eq('id', req.params.instanceId).single();
    if (!inst) return res.status(404).json({ success: false, message: 'Slot not found' });
    if (slotService.resolveCollegeId(inst.college_id) !== collegeId) {
      return res.status(403).json({ success: false, message: 'This slot belongs to another college.' });
    }

    const { data, error } = await supabase
      .from('partner_slot_registrations')
      .select('status, partners!inner(name, gender, is_online, active)')
      .eq('slot_instance_id', req.params.instanceId)
      .eq('status', 'registered');
    if (error) throw error;

    const partners = (data || [])
      .filter((r) => r.partners?.active !== false)
      .map((r) => ({
        name: r.partners?.name,
        gender: r.partners?.gender,
        isOnline: r.partners?.is_online === true,
        registered: true,
      }));
    return res.json({ success: true, partners });
  } catch (err) {
    console.error('[RestaurantSlots] GET /:instanceId/partners error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slot partners' });
  }
});

/** Count orders by bucket for a restaurant across instance ids. */
async function restaurantOrderCounts(restaurantId, instanceIds) {
  if (!instanceIds.length) return {};
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('orders')
    .select('slot_instance_id, status')
    .eq('restaurant_id', restaurantId)
    .in('slot_instance_id', instanceIds);
  if (error) { console.error('[RestaurantSlots] restaurantOrderCounts error:', error.message); return {}; }
  const out = {};
  (data || []).forEach((o) => {
    if (!o.slot_instance_id) return;
    const e = out[o.slot_instance_id] || (out[o.slot_instance_id] = { total: 0, new: 0, active: 0, completed: 0 });
    e.total += 1;
    const b = bucketOf(o.status);
    if (b === 'new') e.new += 1; else if (b === 'completed') e.completed += 1; else if (b === 'active') e.active += 1;
  });
  return out;
}

module.exports = router;
