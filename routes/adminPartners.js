/**
 * Admin Partner Management Router
 *
 * Full CRUD + management for delivery partners.
 * All routes require admin role.
 *
 * Endpoints:
 *   GET    /api/admin/partners              — list all partners with live status
 *   POST   /api/admin/partners              — create partner (Supabase Auth + DB row)
 *   PUT    /api/admin/partners/:id          — update partner details (name, phone, gender)
 *   PUT    /api/admin/partners/:id/disable  — soft-disable (active=false)
 *   PUT    /api/admin/partners/:id/enable   — re-enable  (active=true)
 *   PUT    /api/admin/partners/:id/reset-password — reset Supabase Auth password
 *   GET    /api/admin/partners/:id/performance    — delivered orders + earnings for this partner
 *   GET    /api/admin/partners/:id/settlement     — settlement breakdown for this partner
 *   DELETE /api/admin/partners/:id          — NOT a hard delete; sets active=false (safe delete)
 *
 * Mounted at: /api/admin/partners (index.js)
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

// All routes in this file require admin role
router.use(authenticateToken, requireRole('admin'));

// ─── Partner earning helper ─────────────────────────────────────────────────
function calculatePartnerEarning(packets) {
  const count = parseInt(packets) || 0;
  if (count <= 2) return 20;
  if (count <= 4) return 30;
  if (count <= 6) return 35;
  if (count <= 8) return 40;
  return 45;
}

// ─── GET / (list all partners) ──────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('partners')
      .select(
        'id, supabase_id, name, phone, email, gender, is_online, active, role, ' +
        'lunch_slot_active, evening_slot_active, ' +
        'lunch_room_delivery_active, evening_room_delivery_active, ' +
        'fast_foods_active, biryani_active, created_at, updated_at'
      )
      .order('created_at', { ascending: false });

    if (error) throw error;
    return res.json({ success: true, partners: data || [] });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch partners' });
  }
});

// ─── POST / (create partner) ────────────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const { name, phone, password, gender, email } = req.body;

    if (!name || !phone || !password) {
      return res.status(400).json({ success: false, message: 'name, phone, and password are required' });
    }
    if (!/^[0-9]{10}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'phone must be a 10-digit number' });
    }
    if (password.length < 6) {
      return res.status(400).json({ success: false, message: 'password must be at least 6 characters' });
    }
    if (gender && !['male', 'female'].includes(gender)) {
      return res.status(400).json({ success: false, message: 'gender must be "male" or "female"' });
    }

    const supabase = getSupabase();

    // Check for duplicate phone
    const { data: existing } = await supabase
      .from('partners')
      .select('phone')
      .eq('phone', phone)
      .maybeSingle();

    if (existing) {
      return res.status(409).json({ success: false, message: 'A partner with this phone number already exists' });
    }

    // Create Supabase Auth user
    const partnerEmail = `${phone}@partner.com`;
    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email: partnerEmail,
      password,
      email_confirm: true,
      user_metadata: { name, phone, role: 'partner', gender: gender || null },
      app_metadata: { role: 'partner' },
    });

    if (authError) {
      console.error('[ADMIN/PARTNERS] Supabase Auth create error:', authError.message);
      return res.status(500).json({ success: false, message: 'Failed to create partner auth account' });
    }

    const supabaseUid = authData.user.id;

    // Insert partners row — do NOT store plaintext password
    const { data: partner, error: insertErr } = await supabase
      .from('partners')
      .insert([{
        supabase_id: supabaseUid,
        name,
        phone,
        email: email && email.includes('@') ? email.trim().toLowerCase() : null,
        password: '[managed_by_supabase_auth]', // sentinel — never used for auth
        gender: gender || null,
        is_online: false,
        active: true,
        role: 'partner',
        lunch_slot_active: true,
        evening_slot_active: true,
        lunch_room_delivery_active: true,
        evening_room_delivery_active: true,
        fast_foods_active: true,
        biryani_active: true,
      }])
      .select(
        'id, supabase_id, name, phone, email, gender, is_online, active, role, created_at'
      )
      .single();

    if (insertErr) {
      // Roll back Auth user creation to keep Auth and DB in sync
      await supabase.auth.admin.deleteUser(supabaseUid);
      throw insertErr;
    }

    return res.status(201).json({ success: true, partner });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] POST / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to create partner' });
  }
});

// ─── GET /online-status ─────────────────────────────────────────────────────
/**
 * Returns a list of all active partners with their current online status.
 * Must be defined BEFORE /:id routes to prevent Express matching 'online-status'
 * as a partner UUID parameter.
 */
router.get('/online-status', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('partners')
      .select('id, name, phone, gender, is_online, active, updated_at')
      .eq('active', true)
      .order('name');
    if (error) throw error;
    return res.json({ success: true, partners: data || [] });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] GET /online-status error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch online status' });
  }
});

// ─── PUT /:id (update partner details) ─────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, gender, email } = req.body;

    if (!name && !phone && gender === undefined && email === undefined) {
      return res.status(400).json({ success: false, message: 'No fields to update' });
    }
    if (phone && !/^[0-9]{10}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'phone must be a 10-digit number' });
    }
    if (gender !== undefined && gender !== null && !['male', 'female'].includes(gender)) {
      return res.status(400).json({ success: false, message: 'gender must be "male" or "female"' });
    }

    const supabase = getSupabase();

    // Check duplicate phone if being changed
    if (phone) {
      const { data: dup } = await supabase
        .from('partners')
        .select('id')
        .eq('phone', phone)
        .neq('id', id)
        .maybeSingle();
      if (dup) {
        return res.status(409).json({ success: false, message: 'Phone number already in use by another partner' });
      }
    }

    const updates = {};
    if (name) updates.name = name;
    if (phone) updates.phone = phone;
    if (gender !== undefined) updates.gender = gender;
    if (email !== undefined) updates.email = email ? email.trim().toLowerCase() : null;

    const { data, error } = await supabase
      .from('partners')
      .update(updates)
      .eq('id', id)
      .select('id, name, phone, email, gender, is_online, active, role, created_at, updated_at')
      .single();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Partner not found' });

    // Sync name/gender to Supabase Auth user_metadata if supabase_id is set
    if (data.supabase_id) {
      const metaUpdate = {};
      if (name) metaUpdate.name = name;
      if (phone) metaUpdate.phone = phone;
      if (gender !== undefined) metaUpdate.gender = gender;
      await supabase.auth.admin.updateUserById(data.supabase_id, { user_metadata: metaUpdate })
        .catch((e) => console.warn('[ADMIN/PARTNERS] Auth metadata sync failed:', e.message));
    }

    return res.json({ success: true, partner: data });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] PUT /:id error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to update partner' });
  }
});

// ─── PUT /:id/disable ───────────────────────────────────────────────────────
router.put('/:id/disable', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('partners')
      .update({ active: false, is_online: false })
      .eq('id', id)
      .select('id, name, phone, active, is_online')
      .single();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Partner not found' });

    // Also disable in Supabase Auth (ban user) so JWT cannot be refreshed
    if (data.supabase_id) {
      await supabase.auth.admin.updateUserById(data.supabase_id, { ban_duration: '876600h' })
        .catch((e) => console.warn('[ADMIN/PARTNERS] Auth ban failed:', e.message));
    }

    return res.json({ success: true, partner: data });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] PUT /:id/disable error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to disable partner' });
  }
});

// ─── PUT /:id/enable ────────────────────────────────────────────────────────
router.put('/:id/enable', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();

    const { data: partnerRow, error: fetchErr } = await supabase
      .from('partners')
      .select('id, supabase_id')
      .eq('id', id)
      .single();

    if (fetchErr || !partnerRow) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    const { data, error } = await supabase
      .from('partners')
      .update({ active: true })
      .eq('id', id)
      .select('id, name, phone, active, is_online')
      .single();

    if (error) throw error;

    // Unban in Supabase Auth
    if (partnerRow.supabase_id) {
      await supabase.auth.admin.updateUserById(partnerRow.supabase_id, { ban_duration: 'none' })
        .catch((e) => console.warn('[ADMIN/PARTNERS] Auth unban failed:', e.message));
    }

    return res.json({ success: true, partner: data });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] PUT /:id/enable error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to enable partner' });
  }
});

// ─── PUT /:id/reset-password ────────────────────────────────────────────────
router.put('/:id/reset-password', async (req, res) => {
  try {
    const { id } = req.params;
    const { password } = req.body;

    if (!password || password.length < 6) {
      return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
    }

    const supabase = getSupabase();
    const { data: partnerRow, error: fetchErr } = await supabase
      .from('partners')
      .select('id, supabase_id, name')
      .eq('id', id)
      .single();

    if (fetchErr || !partnerRow) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }
    if (!partnerRow.supabase_id) {
      return res.status(400).json({ success: false, message: 'Partner has no Supabase Auth account' });
    }

    const { error: pwErr } = await supabase.auth.admin.updateUserById(
      partnerRow.supabase_id,
      { password }
    );

    if (pwErr) {
      console.error('[ADMIN/PARTNERS] Password reset error:', pwErr.message);
      return res.status(500).json({ success: false, message: 'Failed to reset password' });
    }

    console.log(`[ADMIN/PARTNERS] Password reset for partner ${id} (${partnerRow.name})`);
    return res.json({ success: true, message: 'Password reset successfully' });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] PUT /:id/reset-password error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to reset password' });
  }
});

// ─── GET /:id/performance ───────────────────────────────────────────────────
/**
 * Returns performance summary for a specific partner:
 * total deliveries, total earnings, orders by status, recent activity.
 */
router.get('/:id/performance', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();

    // Fetch partner info
    const { data: partner, error: pErr } = await supabase
      .from('partners')
      .select('id, name, phone, gender, is_online, active, created_at')
      .eq('id', id)
      .single();

    if (pErr || !partner) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    // Fetch all orders for this partner
    const { data: orders, error: oErr } = await supabase
      .from('orders')
      .select(
        'id, status, delivery_type, number_of_packets, partner_amount, ' +
        'created_at, taken_at, delivered_at, customer_name, hostel_name, ' +
        'room_delivery_charge, total_amount'
      )
      .eq('assigned_partner_id', id)
      .order('created_at', { ascending: false });

    if (oErr) throw oErr;

    const allOrders = orders || [];
    const delivered = allOrders.filter((o) => o.status === 'delivered');
    const active = allOrders.filter((o) =>
      o.status === 'taken' || o.status === 'out_for_delivery'
    );

    const totalEarnings = delivered.reduce((sum, o) => {
      const packets = o.number_of_packets || 1;
      const earning = parseFloat(o.partner_amount) > 0
        ? parseFloat(o.partner_amount)
        : calculatePartnerEarning(packets);
      return sum + earning;
    }, 0);

    return res.json({
      success: true,
      partner,
      performance: {
        totalOrders: allOrders.length,
        deliveredOrders: delivered.length,
        activeOrders: active.length,
        totalEarnings: Number(totalEarnings.toFixed(2)),
        recentOrders: allOrders.slice(0, 10),
      },
    });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] GET /:id/performance error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch performance' });
  }
});

// ─── GET /:id/settlement ────────────────────────────────────────────────────
/**
 * Returns settlement breakdown for a specific partner, grouped by date.
 * Same logic as /api/partner/settlement but accessible by admin for any partner.
 */
router.get('/:id/settlement', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();

    const { data: orders, error } = await supabase
      .from('orders')
      .select(
        'id, items, total_amount, status, payment_method, delivery_date, ' +
        'order_date, delivery_type, room_delivery_charge, partner_amount, ' +
        'food_amount, cod_tax, number_of_packets, customer_name, created_at'
      )
      .eq('assigned_partner_id', id)
      .eq('status', 'delivered')
      .order('created_at', { ascending: false });

    if (error) throw error;

    const settlementByDate = {};
    for (const order of orders || []) {
      const orderDate =
        order.delivery_date ||
        (order.order_date ? order.order_date.split('T')[0] : 'unknown');
      if (!settlementByDate[orderDate]) {
        settlementByDate[orderDate] = { date: orderDate, deliveryTotal: 0, totalOrders: 0, orders: [] };
      }
      const packets = order.number_of_packets || 1;
      const earning = parseFloat(order.partner_amount) > 0
        ? parseFloat(order.partner_amount)
        : calculatePartnerEarning(packets);
      settlementByDate[orderDate].deliveryTotal =
        Number((settlementByDate[orderDate].deliveryTotal + earning).toFixed(2));
      settlementByDate[orderDate].totalOrders += 1;
      settlementByDate[orderDate].orders.push({
        id: order.id,
        customerName: order.customer_name,
        partnerEarning: Number(earning.toFixed(2)),
        orderDate: order.order_date,
      });
    }

    const settlements = Object.values(settlementByDate).sort((a, b) =>
      b.date.localeCompare(a.date)
    );
    return res.json({ success: true, settlements });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] GET /:id/settlement error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch settlement' });
  }
});

// ─── GET /:id/cod-orders ─────────────────────────────────────────────────────
/**
 * COD orders assigned to a specific delivery partner.
 *
 * Scoped strictly by orders.assigned_partner_id = :id AND payment_method='cod'
 * so another partner's orders can never leak in. Returns the FOOD AMOUNT ONLY
 * per order (product/item subtotal) — never taxes, delivery fees, the COD
 * advance, or any commission — plus the total item quantity.
 *
 * Count scope: all COD orders ever assigned to the partner by default. An
 * optional ?days=N (or ?dateFrom/?dateTo) narrows the window; when a window is
 * supplied the returned list, count and totals all reflect the same filter.
 */
router.get('/:id/cod-orders', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();
    const { days, dateFrom, dateTo } = req.query;

    // Verify the partner exists (and surface their name for the UI).
    const { data: partner } = await supabase
      .from('partners')
      .select('id, name, phone, gender')
      .eq('id', id)
      .maybeSingle();
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });

    let query = supabase
      .from('orders')
      .select(
        'id, order_number, customer_name, customer_phone, items, ' +
        'food_amount, total_amount, room_delivery_charge, cod_tax, cod_advance, ' +
        'payment_method, status, delivery_type, restaurant_id, vendor_name, ' +
        'created_at, order_date, delivered_at'
      )
      .eq('assigned_partner_id', id)
      .eq('payment_method', 'cod')
      .order('created_at', { ascending: false });

    // Optional date window (IST day boundaries).
    const IST = 5.5 * 60 * 60 * 1000;
    if (dateFrom || dateTo) {
      if (dateFrom) query = query.gte('created_at', dateFrom);
      if (dateTo) query = query.lte('created_at', dateTo);
    } else if (days && parseInt(days, 10) > 0) {
      const nowIst = new Date(Date.now() + IST);
      const start = new Date(Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate()) - IST - (parseInt(days, 10) - 1) * 86400000);
      query = query.gte('created_at', start.toISOString());
    }

    const { data: rawOrders, error } = await query;
    if (error) throw error;

    // Food amount ONLY — product/item subtotal. For COD, food_amount holds the
    // true food value; derive it defensively for any legacy row where it is 0.
    const foodValueOf = (o) => {
      const food = parseFloat(o.food_amount);
      if (food > 0) return food;
      const tot = parseFloat(o.total_amount) || 0;
      const del = parseFloat(o.room_delivery_charge) || 0;
      const adv = parseFloat(o.cod_tax) || parseFloat(o.cod_advance) || 0;
      return Math.max(0, tot - del - adv);
    };

    // Enrich restaurant name (owner_phone/location not needed here).
    const restaurantIds = [...new Set((rawOrders || []).filter(o => o.restaurant_id).map(o => o.restaurant_id))];
    const restMap = {};
    if (restaurantIds.length > 0) {
      const { data: rests } = await supabase.from('restaurants').select('id, name').in('id', restaurantIds);
      (rests || []).forEach(r => { restMap[r.id] = r.name; });
    }

    // De-dupe defensively by order id (one row per order; guards against any
    // accidental duplication) so counts/totals are never inflated.
    const seen = new Set();
    const orders = [];
    let totalFoodAmount = 0;
    let totalQuantity = 0;

    for (const o of (rawOrders || [])) {
      if (seen.has(o.id)) continue;
      seen.add(o.id);

      let qty = 0;
      try {
        const items = o.items ? (Array.isArray(o.items) ? o.items : JSON.parse(o.items)) : [];
        qty = items.reduce((s, it) => s + (parseInt(it.quantity, 10) || 1), 0);
      } catch { qty = 0; }

      const foodAmount = Number(foodValueOf(o).toFixed(2));
      totalFoodAmount += foodAmount;
      totalQuantity += qty;

      orders.push({
        id: o.id,
        orderNumber: o.order_number,
        customerName: o.customer_name,
        customerPhone: o.customer_phone,
        restaurantName: o.restaurant_id ? (restMap[o.restaurant_id] || o.vendor_name || null) : (o.vendor_name || 'NIVA Deliveries'),
        deliveryType: o.delivery_type || 'normal',
        foodAmount,          // FOOD ONLY — excludes tax, delivery, COD advance, commission
        totalQuantity: qty,
        codAdvancePaid: Number((parseFloat(o.cod_advance) || parseFloat(o.cod_tax) || 0).toFixed(2)),
        status: o.status,
        createdAt: o.created_at,
        deliveredAt: o.delivered_at,
      });
    }

    return res.json({
      success: true,
      partner,
      summary: {
        totalCodOrders: orders.length,                       // distinct COD order count
        totalFoodAmount: Number(totalFoodAmount.toFixed(2)), // Σ food-only subtotals
        totalQuantity,                                       // Σ item quantities
      },
      orders,
    });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] GET /:id/cod-orders error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch partner COD orders' });
  }
});

// ─── DELETE /:id (safe delete — sets active=false, never hard-deletes) ──────
/**
 * Soft-deletes a partner by setting active=false and is_online=false.
 * Historical order data is fully preserved (assigned_partner_id remains).
 * Partner Auth account is banned to prevent login.
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('partners')
      .update({ active: false, is_online: false })
      .eq('id', id)
      .select('id, name, supabase_id')
      .single();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Partner not found' });

    // Ban the Auth account so they can't log in
    if (data.supabase_id) {
      await supabase.auth.admin.updateUserById(data.supabase_id, { ban_duration: '876600h' })
        .catch((e) => console.warn('[ADMIN/PARTNERS] Auth ban on delete failed:', e.message));
    }

    return res.json({ success: true, message: `Partner ${data.name} has been disabled` });
  } catch (err) {
    console.error('[ADMIN/PARTNERS] DELETE /:id error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to disable partner' });
  }
});

module.exports = router;
