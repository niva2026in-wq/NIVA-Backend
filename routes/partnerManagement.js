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
const crypto = require('crypto');
const { getSupabase } = require('../lib/supabase');
const streakService = require('../lib/streakService');
const deliveryOtpService = require('../lib/deliveryOtpService');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { sendStatusUpdateEmail } = require('../lib/emailService');
const customerPushService = require('../lib/customerPushService');
const { sanitizeSearchTerm, buildOrderSearchOrFilter } = require('../lib/orderSearch');

// FCM — used to send stop-siren messages to other partners when an order is claimed
let fcmService;
try { fcmService = require('../lib/fcmService'); } catch { /* non-fatal */ }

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
 * 1-2 packets → ₹15, 3-4 → ₹30, 5-6 → ₹35, 7-8 → ₹40, 9+ → ₹45
 */
function calculatePartnerEarning(packets) {
  const count = parseInt(packets) || 0;
  if (count <= 2) return 15;
  if (count <= 4) return 30;
  if (count <= 6) return 35;
  if (count <= 8) return 40;
  return 45;
}

/**
 * Resolve the actual partner earning for a delivered order.
 * Uses the stored partner_amount when it is a valid positive value that is
 * NOT the old legacy default of ₹20 (which was hardcoded before the tier
 * system was introduced). For any order carrying that legacy ₹20 value, or
 * for orders where partner_amount was never set (0 / null), we re-derive the
 * earning from the packet-count tiers so the partner always sees the correct
 * current rate.
 */
function resolvePartnerEarning(partnerAmountRaw, packets) {
  const stored = parseFloat(partnerAmountRaw);
  // Treat 0, NaN, and the legacy default of 20 as "not set"
  if (stored > 0 && stored !== 20) return stored;
  return calculatePartnerEarning(packets);
}

/**
 * Pure settlement builder — groups a partner's DELIVERED orders by date and
 * computes the per-day and per-order partner earnings.
 *
 * Extracted from the GET /settlement route so it can be unit-tested directly.
 * The caller is responsible for passing ONLY the authenticated partner's
 * delivered orders (the route scopes the query by assigned_partner_id +
 * status='delivered'); this function does no additional filtering so it never
 * hides or double-counts anything — one order in, one order counted.
 *
 * Returns an array of SettlementDay objects sorted newest-date first.
 */
function buildSettlements(orders) {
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
    const partnerEarning = resolvePartnerEarning(order.partner_amount, packets);

    settlementByDate[orderDate].deliveryTotal =
      Number((settlementByDate[orderDate].deliveryTotal + partnerEarning).toFixed(2));
    settlementByDate[orderDate].totalOrders += 1;
    settlementByDate[orderDate].orders.push({
      id: order.id,
      orderNumber: order.order_number,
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
      vendorName: order.vendor_name,
      vendorPlatform: order.vendor_platform,
      restaurantId: order.restaurant_id,
      restaurantPhone: order.restaurant_phone,
      orderDate: order.order_date,
      createdAt: order.created_at,
      placedAt: order.placed_at,
      takenAt: order.taken_at,
      outForDeliveryAt: order.out_for_delivery_at,
      deliveredAt: order.delivered_at,
      status: order.status,
    });
  }

  return Object.values(settlementByDate).sort((a, b) =>
    b.date.localeCompare(a.date)
  );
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
 *
 * Uses resolvePartner() (same as every other route) so that partners whose
 * supabase_id hasn't been backfilled yet are still resolved via their phone.
 * The update is then done by partner.id (PK) which is always present.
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

      // Resolve partner the same way every other route does — handles both
      // supabase_id lookup and the phone-based fallback for older accounts.
      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Partner not found' });
      }

      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('partners')
        .update({ is_online, updated_at: new Date().toISOString() })
        .eq('id', partner.id)           // always present — no supabase_id dependency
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
        'delivery_block, block_delivery_charge, ' +
        'number_of_packets, vendor_platform, room_delivery_charge, ' +
        'payment_method, food_amount, cod_tax, created_at, placed_at, ' +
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

      // Block Delivery (NIVA Foods to an academic block): NOT gender-restricted,
      // so ANY active+online partner can see and claim it. Reuses the room
      // claim/assignment mechanism; no hostel_type filter.
      const nivaBlockPromise = supabase
        .from('orders')
        .select(baseSelect)
        .eq('delivery_type', 'block')
        .is('assigned_partner_id', null)
        .in('status', ['placed', 'taken', 'prepared', 'arrived_at_campus'])
        .order('created_at', { ascending: false });

      const [nivaDelRes, nivaFoodsRes, nivaBlockRes] = await Promise.all([
        nivaDeliveriesPromise, nivaFoodsPromise, nivaBlockPromise,
      ]);
      if (nivaDelRes.error) throw nivaDelRes.error;
      if (nivaFoodsRes.error) throw nivaFoodsRes.error;
      if (nivaBlockRes.error) throw nivaBlockRes.error;

      const orders = [
        ...(nivaDelRes.data || []),
        ...(nivaFoodsRes.data || []),
        ...(nivaBlockRes.data || []),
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

      // Block Delivery is NOT gender-restricted — any partner may claim it. The
      // hostel-gender zone check applies only to Room Delivery orders.
      const isBlockDelivery = orderCheck.delivery_type === 'block';
      if (!isBlockDelivery && orderCheck.hostel_type !== requiredHostelType) {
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

      // Send a silent stop-siren FCM to ALL partners of this hostel type so
      // their native siren stops immediately — even if their app is killed.
      // Non-blocking: push failure must never affect the accept response.
      if (fcmService && updated.hostel_type) {
        fcmService.pushPartnerStopSiren(orderId, updated.hostel_type).catch(err => {
          console.error('[PARTNER] pushPartnerStopSiren failed (non-fatal):', err.message);
        });
        console.log(`[PARTNER_ALERT] order_id=${orderId} action=STOP_ALL reason=ORDER_TAKEN assigned_partner=${partner.id}`);
      }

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

// ─── GET /api/partner/orders/search ────────────────────────────────────────
/**
 * Backend-powered order search, scoped to the authenticated partner.
 *
 * It REUSES the exact eligibility/ownership filters of the matching list so a
 * partner can never find an order they are not allowed to see:
 *   scope=available → the SAME three eligibility groups as GET /available-orders
 *                     (online + gender + unassigned + status/type rules).
 *   scope=active    → assigned to THIS partner, not yet delivered
 *                     (identical to GET /my-orders?status=active).
 *   scope=completed → assigned to THIS partner, delivered
 *                     (identical to GET /my-orders?status=completed).
 *
 * The free-text match (case-insensitive substring) runs in Postgres across
 * order_number, customer_name, customer_phone, hostel_name, room_number,
 * delivery_block and vendor_name, plus restaurant NAME (resolved to ids).
 * Results are capped by `limit` (default 25, max 50) so the partner never
 * downloads a large set just to search.
 *
 * Query params: q (required), scope (default 'available'), limit (optional).
 */
router.get(
  '/orders/search',
  authenticateToken,
  requireRole('partner', 'admin'),
  async (req, res) => {
    try {
      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(404).json({ success: false, message: 'Partner not found' });
      }

      // Empty / syntax-only query → empty result. NEVER fall through to an
      // unfiltered dump (that is what makes a "search" accidentally leak lists).
      const term = sanitizeSearchTerm(req.query.q);
      if (!term) return res.json({ success: true, orders: [] });

      const scope = ['available', 'active', 'completed'].includes(req.query.scope)
        ? req.query.scope
        : 'available';

      const parsedLimit = parseInt(req.query.limit, 10);
      const limit = Math.min(
        Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 25,
        50
      );

      const supabase = getSupabase();

      // Resolve restaurant-NAME matches to ids so "search by restaurant" works
      // even when an order row's vendor_name column was never populated.
      let restaurantIds = [];
      {
        const { data: rests } = await supabase
          .from('restaurants')
          .select('id')
          .ilike('name', `%${term}%`)
          .limit(20);
        restaurantIds = (rests || []).map((r) => r.id);
      }

      const orFilter = buildOrderSearchOrFilter(term, restaurantIds);

      // Column lists copied verbatim from the list routes above so a searched
      // order carries exactly the same fields the list would have returned.
      const myOrdersSelect =
        'id, order_number, customer_name, customer_phone, customer_email, items, total_amount, ' +
        'status, delivery_type, hostel_type, hostel_name, room_number, ' +
        'number_of_packets, vendor_platform, room_delivery_charge, partner_amount, ' +
        'payment_method, food_amount, created_at, placed_at, taken_at, ' +
        'prepared_at, arrived_at_campus_at, ' +
        'out_for_delivery_at, delivered_at, delivery_slot, delivery_date, ' +
        'delivery_mode, order_date, updated_at, cod_tax, settlement_breakdown, ' +
        'restaurant_id, vendor_name';
      const availableSelect =
        'id, order_number, customer_name, customer_phone, items, total_amount, status, ' +
        'delivery_type, hostel_type, hostel_name, room_number, ' +
        'delivery_block, block_delivery_charge, ' +
        'number_of_packets, vendor_platform, room_delivery_charge, ' +
        'payment_method, food_amount, cod_tax, created_at, placed_at, ' +
        'taken_at, prepared_at, arrived_at_campus_at, ' +
        'delivery_slot, delivery_date, delivery_mode, order_date, ' +
        'vendor_name, restaurant_id';

      let orders = [];

      if (scope === 'active' || scope === 'completed') {
        // Owner-scoped — a partner only ever searches their own orders.
        let query = supabase
          .from('orders')
          .select(myOrdersSelect)
          .eq('assigned_partner_id', partner.id)
          .or(orFilter)
          .order('created_at', { ascending: false })
          .limit(limit);

        query = scope === 'active'
          ? query.in('status', ['placed', 'taken', 'prepared', 'arrived_at_campus', 'out_for_delivery'])
          : query.eq('status', 'delivered');

        const { data, error } = await query;
        if (error) throw error;
        orders = data || [];
      } else {
        // available — must honour the SAME gating as GET /available-orders.
        if (!partner.is_online) {
          return res.json({ success: true, orders: [], reason: 'offline' });
        }
        if (!partner.gender) {
          return res.json({ success: true, orders: [], reason: 'gender_not_set' });
        }
        const requiredHostelType = partner.gender === 'male' ? 'boys' : 'girls';
        const base = () =>
          supabase.from('orders').select(availableSelect).or(orFilter);

        const nivaDeliveriesPromise = base()
          .eq('delivery_type', 'room')
          .eq('hostel_type', requiredHostelType)
          .is('assigned_partner_id', null)
          .is('restaurant_id', null)
          .eq('status', 'placed')
          .order('created_at', { ascending: false })
          .limit(limit);

        const nivaFoodsPromise = base()
          .eq('delivery_type', 'room')
          .eq('hostel_type', requiredHostelType)
          .is('assigned_partner_id', null)
          .not('restaurant_id', 'is', null)
          .in('status', ['placed', 'taken', 'prepared', 'arrived_at_campus'])
          .order('created_at', { ascending: false })
          .limit(limit);

        const nivaBlockPromise = base()
          .eq('delivery_type', 'block')
          .is('assigned_partner_id', null)
          .in('status', ['placed', 'taken', 'prepared', 'arrived_at_campus'])
          .order('created_at', { ascending: false })
          .limit(limit);

        const [nivaDelRes, nivaFoodsRes, nivaBlockRes] = await Promise.all([
          nivaDeliveriesPromise, nivaFoodsPromise, nivaBlockPromise,
        ]);
        if (nivaDelRes.error) throw nivaDelRes.error;
        if (nivaFoodsRes.error) throw nivaFoodsRes.error;
        if (nivaBlockRes.error) throw nivaBlockRes.error;

        orders = [
          ...(nivaDelRes.data || []),
          ...(nivaFoodsRes.data || []),
          ...(nivaBlockRes.data || []),
        ]
          .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
          .slice(0, limit);
      }

      const enriched = await enrichOrdersWithRestaurant(supabase, orders);
      return res.json({ success: true, orders: enriched });
    } catch (err) {
      console.error('[PARTNER] GET /orders/search error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to search orders' });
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
        .select('id, status, delivery_type, assigned_partner_id, restaurant_id, qr_handover_verified, customer_id')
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
      //     - REQUIRED: QR scan must be verified before out_for_delivery.
      //     - After QR scan: out_for_delivery → delivered.
      //     - The /scan-qr endpoint handles the taken → out_for_delivery transition.
      //     - Partners CANNOT manually set out_for_delivery for NIVA Foods Room orders.
      const isBlockDeliveryTx = order.delivery_type === 'block';
      const isNivaFoodsRoom = !!order.restaurant_id && order.delivery_type === 'room';

      let allowed;
      if (isBlockDeliveryTx) {
        // Block Delivery: simple partner flow, NO QR handover. The partner can
        // begin delivery once the restaurant has started the order, then mark
        // it delivered. (The restaurant drives placed → taken → prepared.)
        const blockTransitions = {
          placed:            ['out_for_delivery'],
          taken:             ['out_for_delivery'],
          prepared:          ['out_for_delivery'],
          arrived_at_campus: ['out_for_delivery'],
          out_for_delivery:  ['delivered'],
        };
        allowed = blockTransitions[order.status];
      } else if (isNivaFoodsRoom) {
        // QR ENFORCEMENT: For NIVA Foods Room Delivery, the only allowed manual
        // transition is out_for_delivery → delivered.
        // The taken → out_for_delivery transition MUST go through /scan-qr.
        if (targetStatus === 'out_for_delivery') {
          // Block manual out_for_delivery if QR not yet verified
          if (!order.qr_handover_verified) {
            return res.status(403).json({
              success: false,
              error: 'QR_REQUIRED',
              message: 'You must scan the restaurant QR code to begin delivery for Room Delivery orders.'
            });
          }
          // QR is verified: allow this transition from current statuses
          const allowedFromStatuses = ['taken', 'prepared', 'arrived_at_campus'];
          if (!allowedFromStatuses.includes(order.status)) {
            return res.status(409).json({
              success: false,
              message: `Cannot transition from '${order.status}' to '${targetStatus}'`
            });
          }
          allowed = ['out_for_delivery'];
        } else {
          // Only remaining valid transition is delivered
          const foodsRoomTransitions = {
            out_for_delivery: ['delivered'],
          };
          allowed = foodsRoomTransitions[order.status];
        }
      } else {
        // NIVA Deliveries — no QR requirement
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
        .select('id, status, out_for_delivery_at, delivered_at, customer_email, customer_name')
        .single();

      if (updateErr) throw updateErr;

      // Send customer status notification (non-blocking — must not break order flow)
      // Per NIVA rules: customer ONLY gets status emails; no admin/restaurant/partner emails here.
      sendStatusUpdateEmail(
        { id: orderId, customer_name: updated.customer_name, customer_email: updated.customer_email },
        targetStatus
      ).catch(e => {
        console.error('[PARTNER] Status email failed for order', orderId + ':', e.message);
      });

      // Customer push notification + in-app notification (fire-and-forget)
      if (order.customer_id) {
        customerPushService.notifyCustomerOrderStatus({
          id:           orderId,
          customer_id:  order.customer_id,
          order_number: order.order_number,
          vendor_name:  order.vendor_name,
        }, targetStatus).catch((err) => {
          console.error('[PARTNER] customer push failed (non-fatal):', err.message);
        });
      }

      // NIVA Streak: a delivered order may complete the customer's streak and
      // unlock a reward. Fire-and-forget; must never block the status update.
      if (targetStatus === 'delivered' && order.customer_id) {
        streakService.syncCustomerStreaks(supabase, order.customer_id).catch((e) => {
          console.error('[PARTNER] streak sync failed (non-fatal):', e.message);
        });
      }

      return res.json({ success: true, order: updated });
    } catch (err) {
      console.error('[PARTNER] PUT /orders/:orderId/status error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to update order status' });
    }
  }
);

// ─── POST /api/partner/orders/:orderId/verify-delivery-otp ───────────────────
/**
 * Verify the customer's 4-digit Delivery OTP and mark the order delivered.
 *
 * This is the INDEPENDENT delivery-confirmation path for Room & Block delivery.
 * It does NOT require the restaurant QR to have been scanned, nor does it
 * require the order to be out_for_delivery first — the correct OTP is by itself
 * sufficient proof of delivery from ANY active state. (QR scanning remains an
 * optional pickup-confirmation step that moves NIVA Foods Room orders to
 * out_for_delivery; it is never a prerequisite here.)
 *
 * Security (all server-side — nothing trusted from the request body except the
 * submitted code):
 *   1. Authenticated partner identity via resolvePartner(req.user) (JWT).
 *   2. Partner must be assigned to THIS order (assigned_partner_id).
 *   3. Order must be Room or Block delivery.
 *   4. Order must be in a legitimate active (non-terminal) state.
 *   5. OTP verified in constant time against a service-role-only hash.
 *   6. Brute-force limited with a soft, auto-clearing lock.
 *   7. Consumption + delivered transition are atomic and exactly-once, so
 *      earnings / scratch rewards / streak / settlement are never double-applied.
 *
 * Body: { otp: "0427" }
 */
router.post(
  '/orders/:orderId/verify-delivery-otp',
  authenticateToken,
  requireRole('partner'),
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const rawOtp = req.body ? req.body.otp : undefined;

      if (!orderId) {
        return res.status(400).json({ success: false, message: 'orderId is required' });
      }

      // Normalise + validate shape: exactly 4 numeric digits (leading zeros ok).
      const otp = rawOtp == null ? '' : String(rawOtp).trim();
      if (!deliveryOtpService.isValidOtpFormat(otp)) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_OTP_FORMAT',
          message: 'Enter the 4-digit OTP shown on the customer\u2019s screen.',
        });
      }

      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(403).json({ success: false, message: 'Partner not found or not active' });
      }

      const supabase = getSupabase();

      // Read the order with the service-role client (bypasses RLS).
      const { data: order, error: fetchErr } = await supabase
        .from('orders')
        .select(
          'id, status, delivery_type, assigned_partner_id, restaurant_id, ' +
          'customer_id, customer_email, customer_name, order_number, delivered_at'
        )
        .eq('id', orderId)
        .single();

      if (fetchErr || !order) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      const result = await deliveryOtpService.verifyAndDeliver(supabase, {
        order,
        partner,
        submittedOtp: otp,
      });

      if (!result.ok) {
        const payload = { success: false, error: result.code, message: result.message };
        if (result.retryAfter != null) {
          res.set('Retry-After', String(result.retryAfter));
          payload.retryAfter = result.retryAfter;
        }
        return res.status(result.status || 400).json(payload);
      }

      // Fire the existing delivered-order side effects EXACTLY ONCE — only when
      // this request is the one that performed the placed→delivered transition.
      // These are the identical effects the normal status endpoint runs, so no
      // separate completion path is created and nothing double-processes.
      if (result.firedSideEffects) {
        const delivered = result.order || order;
        sendStatusUpdateEmail(
          { id: order.id, customer_name: delivered.customer_name ?? order.customer_name, customer_email: delivered.customer_email ?? order.customer_email },
          'delivered'
        ).catch((e) => {
          console.error('[PARTNER] OTP delivered email failed for order', order.id + ':', e.message);
        });

        // Customer push for OTP-confirmed delivery (fire-and-forget)
        const deliveredCustomerId = delivered.customer_id ?? order.customer_id;
        if (deliveredCustomerId) {
          customerPushService.notifyCustomerOrderStatus({
            id:           order.id,
            customer_id:  deliveredCustomerId,
            order_number: delivered.order_number || order.order_number,
            vendor_name:  order.vendor_name,
          }, 'delivered').catch((err) => {
            console.error('[PARTNER] OTP delivered customer push failed (non-fatal):', err.message);
          });
        }

        const customerId = delivered.customer_id ?? order.customer_id;
        if (customerId) {
          streakService.syncCustomerStreaks(supabase, customerId).catch((e) => {
            console.error('[PARTNER] OTP streak sync failed (non-fatal):', e.message);
          });
        }
        console.log(`[PARTNER] Delivery OTP verified \u2192 order ${order.id} delivered by partner ${partner.id} (${partner.name})`);
      }

      const out = result.order || order;
      return res.status(200).json({
        success: true,
        message: 'Delivery confirmed.',
        order: {
          id: out.id,
          status: 'delivered',
          delivered_at: out.delivered_at || new Date().toISOString(),
          order_number: out.order_number ?? order.order_number,
        },
      });
    } catch (err) {
      console.error('[PARTNER] POST /orders/:orderId/verify-delivery-otp error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to verify delivery OTP' });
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
          'id, order_number, items, total_amount, status, payment_method, delivery_date, ' +
          'order_date, delivery_type, room_delivery_charge, partner_amount, ' +
          'food_amount, cod_tax, maintenance_amount, number_of_packets, ' +
          'customer_name, customer_phone, hostel_name, room_number, hostel_type, ' +
          'vendor_platform, vendor_name, restaurant_id, ' +
          'delivery_slot, delivery_mode, ' +
          'updated_at, created_at, placed_at, taken_at, out_for_delivery_at, delivered_at, ' +
          'settlement_breakdown'
        )
        .eq('assigned_partner_id', partner.id)
        .eq('status', 'delivered')
        .order('created_at', { ascending: false });

      if (error) throw error;

      // Enrich with restaurant phone from restaurants table (restaurant_phone is not
      // a column on orders — it comes from restaurants.owner_phone via enrichment).
      const enrichedOrders = await enrichOrdersWithRestaurant(supabase, orders || []);

      // Group + compute earnings via the pure, unit-tested helper. The query
      // above already scopes to this partner's delivered orders only.
      const settlements = buildSettlements(enrichedOrders);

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

// ─── POST /api/partner/orders/:orderId/scan-qr ──────────────────────────────
/**
 * QR Handover Scan Endpoint — NIVA Foods Room Delivery only
 *
 * Called by the delivery partner after scanning the QR code displayed
 * by the restaurant at handover time.
 *
 * Body: { qr_token: "hex-string-from-qr" }
 *
 * Verifications (all must pass):
 *   1. Authenticated partner (JWT)
 *   2. Partner is assigned to this order
 *   3. Order is a Room Delivery order
 *   4. Order has a restaurant (NIVA Foods Room, not NIVA Deliveries)
 *   5. Restaurant has accepted the order (status is taken/prepared/arrived_at_campus)
 *   6. QR token matches the order's stored token
 *   7. QR has not already been used (one-time use enforcement)
 *
 * On success (atomic update):
 *   - Marks qr_used = TRUE (prevents replay)
 *   - Marks qr_handover_verified = TRUE
 *   - Records qr_scanned_at timestamp
 *   - Records qr_handover_partner_id (which partner scanned)
 *   - Transitions order status → 'out_for_delivery'
 *   - Records out_for_delivery_at timestamp
 *
 * On failure:
 *   - Returns appropriate error (QR invalid, expired, wrong order, etc.)
 *   - Does NOT change order status
 */
router.post(
  '/orders/:orderId/scan-qr',
  authenticateToken,
  requireRole('partner'),
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const { qr_token: submittedToken } = req.body;

      if (!orderId) {
        return res.status(400).json({ success: false, message: 'orderId is required' });
      }
      if (!submittedToken || typeof submittedToken !== 'string' || submittedToken.trim() === '') {
        return res.status(400).json({ success: false, message: 'qr_token is required' });
      }

      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(403).json({ success: false, message: 'Partner not found or not active' });
      }

      const supabase = getSupabase();

      // Fetch full order details needed for all verification checks
      const { data: order, error: fetchErr } = await supabase
        .from('orders')
        .select(
          'id, status, delivery_type, restaurant_id, assigned_partner_id, ' +
          'qr_token, qr_used, qr_handover_verified, qr_generated_at, order_number, ' +
          'customer_email, customer_name'
        )
        .eq('id', orderId)
        .single();

      if (fetchErr || !order) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      // ── Authorization checks ────────────────────────────────────────────

      // 1. Confirm this partner is assigned to the order
      if (order.assigned_partner_id !== partner.id) {
        return res.status(403).json({
          success: false,
          error: 'WRONG_PARTNER',
          message: 'This order is not assigned to you.'
        });
      }

      // 2. Only Room Delivery orders use QR
      if (order.delivery_type !== 'room') {
        return res.status(400).json({
          success: false,
          error: 'NOT_ROOM_DELIVERY',
          message: 'QR handover is only for Room Delivery orders.'
        });
      }

      // 3. Must be NIVA Foods Room (has restaurant), not NIVA Deliveries
      if (!order.restaurant_id) {
        return res.status(400).json({
          success: false,
          error: 'NOT_NIVA_FOODS',
          message: 'QR handover is only for NIVA Foods Room Delivery orders.'
        });
      }

      // 4. Restaurant must have accepted the order first
      const acceptedStatuses = ['taken', 'prepared', 'arrived_at_campus'];
      if (!acceptedStatuses.includes(order.status)) {
        return res.status(409).json({
          success: false,
          error: 'RESTAURANT_NOT_ACCEPTED',
          message: 'The restaurant has not accepted the order yet. Please wait.'
        });
      }

      // 5. Check if QR was already used (one-time enforcement)
      if (order.qr_used) {
        return res.status(409).json({
          success: false,
          error: 'QR_ALREADY_USED',
          message: 'QR already used. This order has already been handed over.'
        });
      }

      // 6. Validate the QR token exists on this order
      if (!order.qr_token) {
        return res.status(400).json({
          success: false,
          error: 'QR_NOT_GENERATED',
          message: 'QR code not yet generated for this order.'
        });
      }

      // 7. Constant-time comparison to prevent timing attacks
      const storedBuffer = Buffer.from(order.qr_token, 'utf8');
      const submittedBuffer = Buffer.from(submittedToken.trim(), 'utf8');
      const tokensMatch =
        storedBuffer.length === submittedBuffer.length &&
        crypto.timingSafeEqual(storedBuffer, submittedBuffer);

      if (!tokensMatch) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_QR',
          message: 'Invalid or expired QR code.'
        });
      }

      // ── All checks passed — perform atomic handover update ──────────────
      const now = new Date().toISOString();
      const { data: updated, error: updateErr } = await supabase
        .from('orders')
        .update({
          status: 'out_for_delivery',
          out_for_delivery_at: now,
          qr_used: true,
          qr_handover_verified: true,
          qr_scanned_at: now,
          qr_handover_partner_id: partner.id,
          updated_at: now,
        })
        .eq('id', orderId)
        .eq('qr_used', false)           // idempotency guard: only update if not already used
        .eq('assigned_partner_id', partner.id)  // double-check ownership in the UPDATE itself
        .select('id, status, order_number, qr_handover_verified, qr_used, out_for_delivery_at')
        .single();

      if (updateErr) {
        // PGRST116 means no rows were updated (race condition — someone else scanned first)
        if (updateErr.code === 'PGRST116') {
          return res.status(409).json({
            success: false,
            error: 'QR_ALREADY_USED',
            message: 'QR already used. This order has already been handed over.'
          });
        }
        console.error('[PARTNER] POST /orders/:orderId/scan-qr update error:', updateErr.message);
        return res.status(500).json({ success: false, message: 'Failed to verify QR handover' });
      }

      if (!updated) {
        return res.status(409).json({
          success: false,
          error: 'QR_ALREADY_USED',
          message: 'QR already used. This order has already been handed over.'
        });
      }

      console.log(`[PARTNER] QR handover verified for order ${orderId} by partner ${partner.id} (${partner.name})`);

      // Send customer notification for out_for_delivery status (non-blocking)
      // Per NIVA rules: only customer gets status emails.
      sendStatusUpdateEmail(
        { id: orderId, customer_name: order.customer_name, customer_email: order.customer_email },
        'out_for_delivery'
      ).catch(e => {
        console.error('[PARTNER] QR scan status email failed for order', orderId + ':', e.message);
      });

      // Customer push for QR handover → out_for_delivery (fire-and-forget)
      if (order.customer_id) {
        customerPushService.notifyCustomerOrderStatus({
          id:           orderId,
          customer_id:  order.customer_id,
          order_number: order.order_number,
          vendor_name:  order.vendor_name,
        }, 'out_for_delivery').catch((err) => {
          console.error('[PARTNER] QR scan customer push failed (non-fatal):', err.message);
        });
      }

      return res.status(200).json({
        success: true,
        message: 'QR verified. Order is now out for delivery.',
        order: {
          id: updated.id,
          status: updated.status,
          order_number: updated.order_number,
          qr_handover_verified: updated.qr_handover_verified,
          out_for_delivery_at: updated.out_for_delivery_at,
        },
      });
    } catch (err) {
      console.error('[PARTNER] POST /orders/:orderId/scan-qr unexpected error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to process QR scan' });
    }
  }
);

// ─── POST /api/partner/scan-qr ──────────────────────────────────────────────
/**
 * Global QR Scan Endpoint — token-only, no orderId in URL.
 *
 * Used by the camera button in the Partner Dashboard footer.
 * The partner opens the camera, scans any QR, and the backend
 * looks up the order by qr_token — the partner doesn't need to
 * pre-select or know which order they're scanning.
 *
 * Body: { qr_token: "hex-string-from-qr" }
 *
 * Flow:
 *   1. Look up the order by qr_token (must exist, must be unused)
 *   2. Verify the authenticated partner is assigned to that order
 *   3. Verify it's a NIVA Foods Room Delivery order
 *   4. Verify restaurant has accepted
 *   5. Perform the same atomic handover update as the order-scoped endpoint
 *
 * Returns the same success/error shape as /orders/:orderId/scan-qr
 * so the frontend can reuse the same result-handling code.
 */
router.post(
  '/scan-qr',
  authenticateToken,
  requireRole('partner'),
  async (req, res) => {
    try {
      const { qr_token: submittedToken } = req.body;

      if (!submittedToken || typeof submittedToken !== 'string' || submittedToken.trim() === '') {
        return res.status(400).json({ success: false, message: 'qr_token is required' });
      }

      const partner = await resolvePartner(req.user);
      if (!partner) {
        return res.status(403).json({ success: false, message: 'Partner not found or not active' });
      }

      const supabase = getSupabase();
      const tokenToFind = submittedToken.trim();

      // Look up the order by its QR token
      // We intentionally do NOT filter by assigned_partner_id here yet — we check it below.
      // This allows returning a clear "not authorized" vs "invalid QR" error.
      const { data: order, error: fetchErr } = await supabase
        .from('orders')
        .select(
          'id, status, delivery_type, restaurant_id, assigned_partner_id, ' +
          'qr_token, qr_used, qr_handover_verified, qr_generated_at, order_number, ' +
          'customer_email, customer_name'
        )
        .eq('qr_token', tokenToFind)
        .maybeSingle();

      if (fetchErr) {
        console.error('[PARTNER] POST /scan-qr fetch error:', fetchErr.message);
        return res.status(500).json({ success: false, message: 'Failed to look up QR code' });
      }

      // No order found with this token → invalid QR
      if (!order) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_QR',
          message: 'Invalid QR code.'
        });
      }

      // ── Authorization checks ────────────────────────────────────────────

      // Confirm this partner is assigned to the order
      if (order.assigned_partner_id !== partner.id) {
        return res.status(403).json({
          success: false,
          error: 'WRONG_PARTNER',
          message: 'You are not authorized for this order.'
        });
      }

      // Only Room Delivery orders use QR
      if (order.delivery_type !== 'room') {
        return res.status(400).json({
          success: false,
          error: 'NOT_ROOM_DELIVERY',
          message: 'QR handover is only for Room Delivery orders.'
        });
      }

      // Must be NIVA Foods Room (has restaurant)
      if (!order.restaurant_id) {
        return res.status(400).json({
          success: false,
          error: 'NOT_NIVA_FOODS',
          message: 'QR handover is only for NIVA Foods Room Delivery orders.'
        });
      }

      // Restaurant must have accepted the order
      const acceptedStatuses = ['taken', 'prepared', 'arrived_at_campus'];
      if (!acceptedStatuses.includes(order.status)) {
        return res.status(409).json({
          success: false,
          error: 'RESTAURANT_NOT_ACCEPTED',
          message: 'The restaurant has not accepted this order yet. Please wait.'
        });
      }

      // One-time use check
      if (order.qr_used) {
        return res.status(409).json({
          success: false,
          error: 'QR_ALREADY_USED',
          message: 'QR already scanned or order already handed over.'
        });
      }

      // ── Atomic handover update ──────────────────────────────────────────
      const now = new Date().toISOString();
      const { data: updated, error: updateErr } = await supabase
        .from('orders')
        .update({
          status: 'out_for_delivery',
          out_for_delivery_at: now,
          qr_used: true,
          qr_handover_verified: true,
          qr_scanned_at: now,
          qr_handover_partner_id: partner.id,
          updated_at: now,
        })
        .eq('id', order.id)
        .eq('qr_used', false)
        .eq('assigned_partner_id', partner.id)
        .select('id, status, order_number, qr_handover_verified, qr_used, out_for_delivery_at')
        .single();

      if (updateErr) {
        if (updateErr.code === 'PGRST116') {
          return res.status(409).json({
            success: false,
            error: 'QR_ALREADY_USED',
            message: 'QR already scanned or order already handed over.'
          });
        }
        console.error('[PARTNER] POST /scan-qr update error:', updateErr.message);
        return res.status(500).json({ success: false, message: 'Failed to verify QR handover' });
      }

      if (!updated) {
        return res.status(409).json({
          success: false,
          error: 'QR_ALREADY_USED',
          message: 'QR already scanned or order already handed over.'
        });
      }

      console.log(`[PARTNER] Global QR scan: order ${order.id} (${updated.order_number}) verified by partner ${partner.id} (${partner.name})`);

      // Send customer notification for out_for_delivery status (non-blocking)
      // Per NIVA rules: customer ONLY gets status emails; no admin/restaurant/partner emails.
      sendStatusUpdateEmail(
        { id: order.id, customer_name: order.customer_name, customer_email: order.customer_email },
        'out_for_delivery'
      ).catch(e => {
        console.error('[PARTNER] QR scan status email failed for order', order.id + ':', e.message);
      });

      // Customer push for global QR scan → out_for_delivery (fire-and-forget)
      if (order.customer_id) {
        customerPushService.notifyCustomerOrderStatus({
          id:           order.id,
          customer_id:  order.customer_id,
          order_number: order.order_number,
          vendor_name:  order.vendor_name,
        }, 'out_for_delivery').catch((err) => {
          console.error('[PARTNER] Global QR scan customer push failed (non-fatal):', err.message);
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Order handed over successfully.',
        order: {
          id: updated.id,
          status: updated.status,
          order_number: updated.order_number,
          qr_handover_verified: updated.qr_handover_verified,
          out_for_delivery_at: updated.out_for_delivery_at,
        },
      });
    } catch (err) {
      console.error('[PARTNER] POST /scan-qr unexpected error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to process QR scan' });
    }
  }
);

// Expose pure helpers on the router for unit testing. Attaching them as
// properties keeps `module.exports = router` intact so index.js's
// `app.use('/api/partner', partnerManagementRouter)` is unaffected.
router._test = {
  calculatePartnerEarning,
  resolvePartnerEarning,
  buildSettlements,
};

module.exports = router;


