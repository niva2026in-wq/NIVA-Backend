/**
 * Partner Management Router
 *
 * Handles all delivery partner operations:
 *   - Partner dashboard: available orders (gender-matched, unclaimed)
 *   - Atomic order acceptance (no race conditions)
 *   - Order status transitions (taken → out_for_delivery → delivered)
 *   - Online/offline toggle
 *   - Per-partner settlement
 *   - Partner profile
 *
 * Security model:
 *   - All partner identity resolved from req.user (JWT), NEVER from request body
 *   - Partners can only access their own orders
 *   - Admin can access all partner data
 *
 * Mounted at: /api/partner (index.js)
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Attach the restaurant contact phone (and name) to each order so the partner
 * UI can show a "Call Restaurant" action for NIVA Foods orders.
 * The restaurant's contact number is stored in restaurants.owner_phone.
 * NIVA Deliveries orders (no restaurant_id) are returned unchanged.
 */
async function enrichOrdersWithRestaurant(supabase, orders) {
  if (!Array.isArray(orders) || orders.length === 0) return orders;

  const restaurantIds = [...new Set(orders.map((o) => o.restaurant_id).filter(Boolean))];
  if (restaurantIds.length === 0) return orders;

  const { data: restaurants, error } = await supabase
    .from('restaurants')
    .select('id, name, owner_phone')
    .in('id', restaurantIds);

  if (error) {
    // Non-fatal: return orders without the phone rather than failing the request.
    console.error('[PARTNER] enrichOrdersWithRestaurant failed:', error.message);
    return orders;
  }

  const byId = new Map((restaurants || []).map((r) => [r.id, r]));
  return orders.map((o) => {
    const r = o.restaurant_id ? byId.get(o.restaurant_id) : null;
    if (!r) return o;
    return {
      ...o,
      restaurant_phone: o.restaurant_phone || r.owner_phone || null,
      vendor_name: o.vendor_name || r.name || null,
    };
  });
}

/**
 * Resolve partner row from the authenticated Supabase user.
 * Primary lookup: supabase_id (set on new partners or after migration).
 * Fallback: phone extracted from the synthetic email (phone@partner.com).
 * This ensures existing partners whose supabase_id wasn't backfilled still work.
 */
async function resolvePartner(user) {
  const supabase = getSupabase();
  const supabaseUid = user.id;

  // Primary: match by supabase_id
  const { data: byId, error: err1 } = await supabase
    .from('partners')
    .select('*')
    .eq('supabase_id', supabaseUid)
    .eq('active', true)
    .maybeSingle();

  if (err1) throw new Error(`Partner lookup failed: ${err1.message}`);
  if (byId) {
    // Ensure supabase_id is written for future fast lookups
    return byId;
  }

  // Fallback: extract phone from synthetic email (phone@partner.com)
  const email = user.email || '';
  const phoneMatch = email.match(/^(\d+)@partner\.com$/i);
  if (!phoneMatch) return null;

  const phone = phoneMatch[1];
  const { data: byPhone, error: err2 } = await supabase
    .from('partners')
    .select('*')
    .eq('phone', phone)
    .eq('active', true)
    .maybeSingle();

  if (err2) throw new Error(`Partner lookup by phone failed: ${err2.message}`);

  // Backfill supabase_id so next request uses the fast path
  if (byPhone && !byPhone.supabase_id) {
    supabase
      .from('partners')
      .update({ supabase_id: supabaseUid })
      .eq('id', byPhone.id)
      .then(() => {})
      .catch(() => {}); // fire-and-forget, non-blocking
  }

  return byPhone;
}

/**
 * Partner earning tiers — must match frontend roomDeliveryUtils.js
 */
function calculatePartnerEarning(packets) {
  const count = parseInt(packets) || 0;
  if (count <= 2) return 20;
  if (count <= 4) return 30;
  if (count <= 6) return 35;
  if (count <= 8) return 40;
  return 45;
}

// ─── GET /api/partner/profile ───────────────────────────────────────────────
/**
 * Returns the authenticated partner's profile row.
 * Identity derived from JWT only — never from query params.
 */
router.get(
  '/profile',
  authenticateToken,
  requireRole('partner', 'admin'),
  async (req, res) => {
    try {
      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Partner not found' });
      }
      const { password: _, ...safePartner } = partner;
      return res.json({ success: true, partner: safePartner });
    } catch (err) {
      console.error('[PARTNER] GET /profile error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to fetch profile' });
    }
  }
);

// ─── PUT /api/partner/online-status ────────────────────────────────────────
/**
 * Toggle partner online/offline status.
 * Body: { is_online: boolean }
 * Only eligible (active, correct gender) orders will reach this partner when online.
 */
router.put(
  '/online-status',
  authenticateToken,
  requireRole('partner'),
  async (req, res) => {
    try {
      const { is_online } = req.body;
      if (typeof is_online !== 'boolean') {
        return res.status(400).json({ success: false, message: 'is_online must be a boolean' });
      }

      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('partners')
        .update({ is_online, updated_at: new Date().toISOString() })
        .eq('supabase_id', req.user.id)
        .eq('active', true)
        .select('id, name, phone, gender, is_online, active')
        .single();

      if (error) throw error;
      if (!data) return res.status(404).json({ success: false, message: 'Partner not found' });

      return res.json({ success: true, partner: data });
    } catch (err) {
      console.error('[PARTNER] PUT /online-status error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to update online status' });
    }
  }
);

// ─── GET /api/partner/available-orders ─────────────────────────────────────
/**
 * Returns unassigned delivery orders eligible for this partner.
 *
 * Business rules:
 *   - NIVA Deliveries (delivery_type=room, no restaurant_id):
 *       Show status='placed' — partner assigns partner + status becomes 'taken'.
 *   - NIVA Foods Room Delivery (delivery_type=room, has restaurant_id):
 *       Show ANY unclaimed room order (placed, taken, prepared, arrived_at_campus).
 *       Partner CAN take/accept at any time. However, the partner cannot update
 *       to 'out_for_delivery' until the restaurant reaches 'arrived_at_campus'.
 *   - NIVA Foods Normal Delivery (delivery_type=normal): NEVER show to partners.
 *
 * Eligibility:
 *   1. Partner must be active and online
 *   2. No assigned_partner_id
 *   3. hostel_type matches partner gender
 */
router.get(
  '/available-orders',
  authenticateToken,
  requireRole('partner', 'admin'),
  async (req, res) => {
    try {
      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Partner not found' });
      }

      if (!partner.is_online) {
        return res.json({ success: true, orders: [], reason: 'offline' });
      }

      if (!partner.gender) {
        return res.json({ success: true, orders: [], reason: 'gender_not_set' });
      }

      const supabase = getSupabase();
      const requiredHostelType = partner.gender === 'male' ? 'boys' : 'girls';

      const baseSelect =
        'id, order_number, customer_name, customer_phone, items, total_amount, status, ' +
        'delivery_type, hostel_type, hostel_name, room_number, ' +
        'number_of_packets, vendor_platform, room_delivery_charge, ' +
        'payment_method, food_amount, created_at, placed_at, ' +
        'taken_at, prepared_at, arrived_at_campus_at, ' +
        'delivery_slot, delivery_date, delivery_mode, order_date, ' +
        'vendor_name, restaurant_id';

      // NIVA Deliveries (no restaurant): status='placed'
      const nivaDeliveriesPromise = supabase
        .from('orders')
        .select(baseSelect)
        .eq('delivery_type', 'room')
        .eq('hostel_type', requiredHostelType)
        .is('assigned_partner_id', null)
        .is('restaurant_id', null)
        .eq('status', 'placed')
        .order('created_at', { ascending: false });

      // NIVA Foods Room: ANY unclaimed room order that the restaurant has started
      // (placed, taken, prepared, arrived_at_campus). Partner can take at any time.
      const nivaFoodsPromise = supabase
        .from('orders')
        .select(baseSelect)
        .eq('delivery_type', 'room')
        .eq('hostel_type', requiredHostelType)
        .is('assigned_partner_id', null)
        .not('restaurant_id', 'is', null)
        .in('status', ['placed', 'taken', 'prepared', 'arrived_at_campus'])
        .order('created_at', { ascending: false });

      const [nivaDelRes, nivaFoodsRes] = await Promise.all([nivaDeliveriesPromise, nivaFoodsPromise]);
      if (nivaDelRes.error) throw nivaDelRes.error;
      if (nivaFoodsRes.error) throw nivaFoodsRes.error;

      const orders = [
        ...(nivaDelRes.data || []),
        ...(nivaFoodsRes.data || []),
      ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

      const enriched = await enrichOrdersWithRestaurant(supabase, orders || []);
      return res.json({ success: true, orders: enriched });
    } catch (err) {
      console.error('[PARTNER] GET /available-orders error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to fetch available orders' });
    }
  }
);

// ─── POST /api/partner/orders/:orderId/accept ───────────────────────────────
/**
 * Atomically accept / claim an available order.
 *
 * Uses a conditional UPDATE ... WHERE assigned_partner_id IS NULL so that
 * exactly one partner can ever claim an order. Postgres row-level locking
 * ensures this is safe under concurrent requests — no application-level
 * locking or queuing is needed.
 *
 * If the row has already been claimed (assigned_partner_id IS NOT NULL),
 * the UPDATE matches zero rows and we return 409 Conflict.
 */
router.post(
  '/orders/:orderId/accept',
  authenticateToken,
  requireRole('partner'),
  async (req, res) => {
    try {
      const { orderId } = req.params;
      if (!orderId) {
        return res.status(400).json({ success: false, message: 'orderId is required' });
      }

      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(403).json({ success: false, message: 'Partner not found or not active' });
      }
      if (!partner.is_online) {
        return res.status(403).json({ success: false, message: 'You must be online to accept orders' });
      }
      if (!partner.gender) {
        return res.status(403).json({ success: false, message: 'Partner gender is not configured. Contact admin.' });
      }

      const supabase = getSupabase();
      const requiredHostelType = partner.gender === 'male' ? 'boys' : 'girls';
      const now = new Date().toISOString();

      // Business logic:
      //   - NIVA Deliveries (no restaurant_id):
      //       Partner accept → status transitions 'placed' → 'taken'.
      //       Partner then continues taken → out_for_delivery → delivered.
      //   - NIVA Foods Room (has restaurant_id):
      //       Partner can accept at ANY time (placed, taken, prepared, arrived_at_campus).
      //       On accept: partner is ASSIGNED but the order status does NOT change.
      //       The partner must wait for the restaurant to reach 'arrived_at_campus'
      //       before they can update to 'out_for_delivery'.

      // First, fetch the order to determine its type
      const { data: orderCheck, error: checkError } = await supabase
        .from('orders')
        .select('id, status, restaurant_id, delivery_type, hostel_type, assigned_partner_id')
        .eq('id', orderId)
        .single();

      if (checkError || !orderCheck) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      if (orderCheck.assigned_partner_id) {
        return res.status(409).json({ success: false, message: 'Order already accepted by another partner', error_code: 'ORDER_ALREADY_CLAIMED' });
      }

      if (orderCheck.hostel_type !== requiredHostelType) {
        return res.status(403).json({ success: false, message: 'Order not eligible for your delivery zone' });
      }

      const isNivaFoodsRoom = !!orderCheck.restaurant_id;
      const isNivaDeliveries = !orderCheck.restaurant_id;

      if (isNivaDeliveries && orderCheck.status !== 'placed') {
        return res.status(409).json({ success: false, message: 'Order is no longer available', error_code: 'ORDER_ALREADY_CLAIMED' });
      }

      // NIVA Foods Room: partner can accept at any active status
      if (isNivaFoodsRoom && !['placed', 'taken', 'prepared', 'arrived_at_campus'].includes(orderCheck.status)) {
        return res.status(409).json({ success: false, message: 'Order is no longer available', error_code: 'ORDER_ALREADY_CLAIMED' });
      }

      // Build update payload — assign partner to the order
      const updatePayload = {
        assigned_partner_id: partner.id,
        partner_id: partner.id,
        partner_name: partner.name,
        partner_phone: partner.phone,
        updated_at: now,
      };

      if (isNivaDeliveries) {
        // Partner owns the full lifecycle — set status to 'taken'
        updatePayload.status = 'taken';
        updatePayload.taken_at = now;
      }
      // For NIVA Foods Room: Do NOT change the order status.
      // The partner is assigned, but the restaurant still controls
      // the status until 'arrived_at_campus'. The partner can only
      // update to 'out_for_delivery' after that.

      const { data: updated, error } = await supabase
        .from('orders')
        .update(updatePayload)
        .eq('id', orderId)
        .is('assigned_partner_id', null)
        .select()
        .single();

      if (error) {
        // PGRST116: no rows returned = already claimed or order doesn't exist
        if (error.code === 'PGRST116') {
          return res.status(409).json({
            success: false,
            message: 'Order already accepted by another partner or is no longer available',
            error_code: 'ORDER_ALREADY_CLAIMED',
          });
        }
        throw error;
      }

      if (!updated) {
        return res.status(409).json({
          success: false,
          message: 'Order already accepted by another partner or is no longer available',
          error_code: 'ORDER_ALREADY_CLAIMED',
        });
      }

      console.log(`[PARTNER] Order ${orderId} claimed by partner ${partner.id} (${partner.name})`);

      return res.json({
        success: true,
        message: 'Order accepted successfully',
        order: {
          id: updated.id,
          status: updated.status,
          taken_at: updated.taken_at,
          partner_name: updated.partner_name,
          partner_phone: updated.partner_phone,
        },
      });
    } catch (err) {
      console.error('[PARTNER] POST /orders/:orderId/accept error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to accept order' });
    }
  }
);

// ─── GET /api/partner/my-orders ────────────────────────────────────────────
/**
 * Returns orders assigned to this partner only.
 * Scoped entirely by partner.id — partners NEVER see another partner's orders.
 *
 * Query params:
 *   status: 'active' | 'completed' | 'all'  (default: 'all')
 */
router.get(
  '/my-orders',
  authenticateToken,
  requireRole('partner', 'admin'),
  async (req, res) => {
    try {
      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Partner not found' });
      }

      const { status: statusFilter } = req.query;
      const supabase = getSupabase();

      let query = supabase
        .from('orders')
        .select(
          'id, order_number, customer_name, customer_phone, customer_email, items, total_amount, ' +
          'status, delivery_type, hostel_type, hostel_name, room_number, ' +
          'number_of_packets, vendor_platform, room_delivery_charge, partner_amount, ' +
          'payment_method, food_amount, created_at, placed_at, taken_at, ' +
          'prepared_at, arrived_at_campus_at, ' +
          'out_for_delivery_at, delivered_at, delivery_slot, delivery_date, ' +
          'delivery_mode, order_date, updated_at, cod_tax, settlement_breakdown, ' +
          'restaurant_id, vendor_name'
        )
        .eq('assigned_partner_id', partner.id)
        .order('created_at', { ascending: false });

      if (statusFilter === 'active') {
        query = query.in('status', ['placed', 'taken', 'prepared', 'arrived_at_campus', 'out_for_delivery']);
      } else if (statusFilter === 'completed') {
        query = query.eq('status', 'delivered');
      }

      const { data: orders, error } = await query;
      if (error) throw error;

      const enriched = await enrichOrdersWithRestaurant(supabase, orders || []);
      return res.json({ success: true, orders: enriched });
    } catch (err) {
      console.error('[PARTNER] GET /my-orders error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
    }
  }
);

// ─── PUT /api/partner/orders/:orderId/status ───────────────────────────────
/**
 * Advance an order through the delivery lifecycle.
 *
 * Allowed transitions (partner only):
 *   taken → out_for_delivery
 *   out_for_delivery → delivered
 *
 * Security: verifies the order is assigned to THIS partner before updating.
 */
router.put(
  '/orders/:orderId/status',
  authenticateToken,
  requireRole('partner'),
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const { status: targetStatus } = req.body;

      if (!orderId || !targetStatus) {
        return res.status(400).json({ success: false, message: 'orderId and status are required' });
      }

      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(403).json({ success: false, message: 'Partner not found or not active' });
      }

      const supabase = getSupabase();

      // Fetch order and verify ownership
      const { data: order, error: fetchErr } = await supabase
        .from('orders')
        .select('id, status, delivery_type, assigned_partner_id, restaurant_id')
        .eq('id', orderId)
        .single();

      if (fetchErr || !order) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      // Ownership check — a partner can only update their own orders
      if (order.assigned_partner_id !== partner.id) {
        return res.status(403).json({ success: false, message: 'This order is not assigned to you' });
      }

      if (order.delivery_type !== 'room') {
        return res.status(403).json({ success: false, message: 'Partners can only update room delivery orders' });
      }

      // Reject restaurant-owner statuses (partners cannot touch these)
      const restaurantStatuses = ['accepted', 'preparing', 'prepared', 'arrived_at_campus', 'ready_for_pickup', 'picked_up', 'pending'];
      if (restaurantStatuses.includes(targetStatus)) {
        return res.status(403).json({ success: false, message: 'Cannot transition to a restaurant owner status' });
      }

      // Allowed partner transitions differ by order source:
      //   NIVA Deliveries (no restaurant): taken → out_for_delivery → delivered
      //   NIVA Foods Room (has restaurant):
      //     - Preferred path: partner waits for restaurant to reach 'arrived_at_campus',
      //       then goes out_for_delivery → delivered.
      //     - Fallback: if partner already has the food (status is 'taken' or 'prepared'),
      //       partner can still proceed to out_for_delivery → delivered without being blocked.
      //       This prevents the partner from being stuck because the restaurant forgot a
      //       status click after handing over the food.
      const isNivaFoodsRoom = !!order.restaurant_id;

      let allowed;
      if (isNivaFoodsRoom) {
        // Normal path: arrived_at_campus → out_for_delivery → delivered
        // Fallback path (restaurant forgot to click 'arrived_at_campus'):
        //   taken / prepared → out_for_delivery → delivered
        const foodsRoomTransitions = {
          arrived_at_campus: ['out_for_delivery'],
          taken:             ['out_for_delivery'],   // fallback: restaurant has handed over food
          prepared:          ['out_for_delivery'],   // fallback: restaurant has handed over food
          out_for_delivery:  ['delivered'],
        };
        allowed = foodsRoomTransitions[order.status];
      } else {
        // NIVA Deliveries
        const nivaDeliveriesTransitions = {
          taken:            ['out_for_delivery'],
          out_for_delivery: ['delivered'],
        };
        allowed = nivaDeliveriesTransitions[order.status];
      }
      if (!allowed || !allowed.includes(targetStatus)) {
        return res.status(409).json({
          success: false,
          message: `Cannot transition from '${order.status}' to '${targetStatus}'`,
        });
      }

      const now = new Date().toISOString();
      const updateObj = { status: targetStatus, updated_at: now };
      if (targetStatus === 'out_for_delivery') updateObj.out_for_delivery_at = now;
      if (targetStatus === 'delivered') updateObj.delivered_at = now;

      const { data: updated, error: updateErr } = await supabase
        .from('orders')
        .update(updateObj)
        .eq('id', orderId)
        .select('id, status, out_for_delivery_at, delivered_at')
        .single();

      if (updateErr) throw updateErr;

      return res.json({ success: true, order: updated });
    } catch (err) {
      console.error('[PARTNER] PUT /orders/:orderId/status error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to update order status' });
    }
  }
);

// ─── GET /api/partner/settlement ────────────────────────────────────────────
/**
 * Returns per-partner settlement data grouped by date.
 * A partner sees ONLY their own delivered orders — never another partner's.
 */
router.get(
  '/settlement',
  authenticateToken,
  requireRole('partner', 'admin'),
  async (req, res) => {
    try {
      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Partner not found' });
      }

      const supabase = getSupabase();

      const { data: orders, error } = await supabase
        .from('orders')
        .select(
          'id, items, total_amount, status, payment_method, delivery_date, ' +
          'order_date, delivery_type, room_delivery_charge, partner_amount, ' +
          'food_amount, cod_tax, maintenance_amount, number_of_packets, ' +
          'customer_name, customer_phone, hostel_name, room_number, hostel_type, ' +
          'vendor_platform, delivery_slot, delivery_mode, ' +
          'updated_at, created_at, placed_at, taken_at, out_for_delivery_at, delivered_at, ' +
          'settlement_breakdown'
        )
        .eq('assigned_partner_id', partner.id)
        .eq('status', 'delivered')
        .order('created_at', { ascending: false });

      if (error) throw error;

      const settlementByDate = {};

      for (const order of orders || []) {
        const items = typeof order.items === 'string'
          ? (() => { try { return JSON.parse(order.items); } catch { return []; } })()
          : (order.items || []);

        const orderDate =
          order.delivery_date ||
          (order.order_date ? order.order_date.split('T')[0] : 'unknown');

        if (!settlementByDate[orderDate]) {
          settlementByDate[orderDate] = {
            date: orderDate,
            deliveryTotal: 0,
            totalOrders: 0,
            orders: [],
          };
        }

        const totalQty = items.reduce((s, it) => s + (parseInt(it.quantity) || 1), 0);
        const packets = order.number_of_packets || totalQty;
        const partnerEarning = parseFloat(order.partner_amount) > 0
          ? parseFloat(order.partner_amount)
          : calculatePartnerEarning(packets);

        settlementByDate[orderDate].deliveryTotal =
          Number((settlementByDate[orderDate].deliveryTotal + partnerEarning).toFixed(2));
        settlementByDate[orderDate].totalOrders += 1;
        settlementByDate[orderDate].orders.push({
          id: order.id,
          customerName: order.customer_name,
          customerPhone: order.customer_phone,
          hostelName: order.hostel_name,
          roomNumber: order.room_number,
          hostelType: order.hostel_type,
          items: items.map((it) => ({ name: it.name, quantity: it.quantity, price: it.price })),
          partnerEarning: Number(partnerEarning.toFixed(2)),
          totalAmount: order.total_amount,
          foodAmount: order.food_amount,
          deliveryCharge: order.room_delivery_charge,
          paymentMethod: order.payment_method,
          deliveryType: order.delivery_type || 'normal',
          deliverySlot: order.delivery_slot,
          vendorPlatform: order.vendor_platform,
          orderDate: order.order_date,
          createdAt: order.created_at,
          placedAt: order.placed_at,
          takenAt: order.taken_at,
          outForDeliveryAt: order.out_for_delivery_at,
          deliveredAt: order.delivered_at,
          status: order.status,
        });
      }

      const settlements = Object.values(settlementByDate).sort((a, b) =>
        b.date.localeCompare(a.date)
      );

      return res.json({ success: true, settlements });
    } catch (err) {
      console.error('[PARTNER] GET /settlement error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to fetch settlement' });
    }
  }
);

// ─── PUT /api/partner/slot-control ─────────────────────────────────────────
/**
 * Update partner slot / room-delivery / stock toggles.
 * Preserved from the legacy implementation — partner controls
 * slot availability for NIVA Foods orders.
 */
router.put(
  '/slot-control',
  authenticateToken,
  requireRole('partner', 'admin'),
  async (req, res) => {
    try {
      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Partner not found' });
      }

      const supabase = getSupabase();
      const allowed = [
        'lunch_slot_active', 'evening_slot_active',
        'lunch_room_delivery_active', 'evening_room_delivery_active',
        'fast_foods_active', 'biryani_active',
      ];

      const updates = {};
      // Accept either camelCase (legacy) or snake_case keys
      const camelToSnake = {
        lunchSlotActive: 'lunch_slot_active',
        eveningSlotActive: 'evening_slot_active',
        lunchRoomDeliveryActive: 'lunch_room_delivery_active',
        eveningRoomDeliveryActive: 'evening_room_delivery_active',
        fastFoodsActive: 'fast_foods_active',
        biryaniActive: 'biryani_active',
      };

      for (const [k, v] of Object.entries(req.body)) {
        const snakeKey = camelToSnake[k] || k;
        if (allowed.includes(snakeKey) && typeof v === 'boolean') {
          updates[snakeKey] = v;
        }
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ success: false, message: 'No valid fields to update' });
      }

      updates.updated_at = new Date().toISOString();

      const { data, error } = await supabase
        .from('partners')
        .update(updates)
        .eq('id', partner.id)
        .select()
        .single();

      if (error) throw error;
      const { password: _, ...safePartner } = data;
      return res.json({ success: true, partner: safePartner });
    } catch (err) {
      console.error('[PARTNER] PUT /slot-control error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to update slot control' });
    }
  }
);

module.exports = router;
