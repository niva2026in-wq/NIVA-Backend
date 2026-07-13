/**
 * Delivery Availability Router
 *
 * Mounted at /api/delivery
 * Provides:
 *   - Instant delivery availability check (checks eligible online partners)
 *   - Restaurant slot availability management
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole, extractRestaurantId } = require('../middleware/auth');

const router = express.Router();

// ─── GET /instant-availability ──────────────────────────────────────────────
/**
 * Public endpoint — checks if instant delivery is available for a given hostel type.
 * Business rules:
 *   1. Partner is active
 *   2. Partner is online
 *   3. Partner gender matches the hostel type
 *   4. Partner is available (not maxed out on active orders)
 *
 * Query params:
 *   hostelType: 'boys' | 'girls' (required)
 *
 * Returns: { available: boolean, message?: string }
 */
router.get('/instant-availability', async (req, res) => {
  try {
    const { hostelType } = req.query;

    if (!hostelType || !['boys', 'girls'].includes(hostelType)) {
      return res.json({
        success: true,
        available: false,
        message: 'Instant Delivery is currently unavailable. Please choose Slot Delivery instead.'
      });
    }

    const supabase = getSupabase();
    const requiredGender = hostelType === 'boys' ? 'male' : 'female';

    // Check for eligible online partners matching the gender
    const { data: eligiblePartners, error } = await supabase
      .from('partners')
      .select('id, name')
      .eq('active', true)
      .eq('is_online', true)
      .eq('gender', requiredGender);

    if (error) throw error;

    if (!eligiblePartners || eligiblePartners.length === 0) {
      return res.json({
        success: true,
        available: false,
        message: 'Instant Delivery is currently unavailable. Please choose Slot Delivery instead.'
      });
    }

    // Check if at least one partner doesn't have too many active orders
    const partnerIds = eligiblePartners.map(p => p.id);
    const { data: activeOrders, error: ordErr } = await supabase
      .from('orders')
      .select('assigned_partner_id')
      .in('assigned_partner_id', partnerIds)
      .in('status', ['taken', 'out_for_delivery']);

    if (ordErr) throw ordErr;

    // Count active orders per partner
    const orderCounts = {};
    (activeOrders || []).forEach(o => {
      orderCounts[o.assigned_partner_id] = (orderCounts[o.assigned_partner_id] || 0) + 1;
    });

    // A partner is available if they have fewer than 5 active orders
    const MAX_ACTIVE_ORDERS = 5;
    const availablePartner = eligiblePartners.some(p => (orderCounts[p.id] || 0) < MAX_ACTIVE_ORDERS);

    if (!availablePartner) {
      return res.json({
        success: true,
        available: false,
        message: 'Instant Delivery is currently unavailable. Please choose Slot Delivery instead.'
      });
    }

    return res.json({ success: true, available: true });
  } catch (err) {
    console.error('[Delivery] GET /instant-availability error:', err.message);
    // Default to unavailable on error for safety
    return res.json({
      success: true,
      available: false,
      message: 'Instant Delivery is currently unavailable. Please choose Slot Delivery instead.'
    });
  }
});

// ─── GET /restaurant-slots/:restaurantId ────────────────────────────────────
/**
 * Public endpoint — returns slot availability for a specific restaurant.
 * Used by customers to see which slots are enabled.
 */
router.get('/restaurant-slots/:restaurantId', async (req, res) => {
  try {
    const { restaurantId } = req.params;
    const supabase = getSupabase();

    const { data: restaurant, error } = await supabase
      .from('restaurants')
      .select('id, name, slot_breakfast, slot_lunch, slot_evening, slot_dinner')
      .eq('id', restaurantId)
      .single();

    if (error || !restaurant) {
      return res.json({
        success: true,
        slots: { breakfast: true, lunch: true, evening: true, dinner: true }
      });
    }

    return res.json({
      success: true,
      slots: {
        breakfast: restaurant.slot_breakfast !== false,
        lunch: restaurant.slot_lunch !== false,
        evening: restaurant.slot_evening !== false,
        dinner: restaurant.slot_dinner !== false,
      }
    });
  } catch (err) {
    console.error('[Delivery] GET /restaurant-slots error:', err.message);
    return res.json({
      success: true,
      slots: { breakfast: true, lunch: true, evening: true, dinner: true }
    });
  }
});

// ─── PUT /restaurant-slots (Protected - Restaurant Owner) ───────────────────
/**
 * Restaurant owner manages their slot availability.
 * Body: { breakfast?: boolean, lunch?: boolean, evening?: boolean, dinner?: boolean }
 */
router.put(
  '/restaurant-slots',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const { breakfast, lunch, evening, dinner } = req.body;
      const supabase = getSupabase();

      const updates = {};
      if (typeof breakfast === 'boolean') updates.slot_breakfast = breakfast;
      if (typeof lunch === 'boolean') updates.slot_lunch = lunch;
      if (typeof evening === 'boolean') updates.slot_evening = evening;
      if (typeof dinner === 'boolean') updates.slot_dinner = dinner;

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ success: false, message: 'No valid slot fields provided' });
      }

      const { data, error } = await supabase
        .from('restaurants')
        .update(updates)
        .eq('id', req.restaurantId)
        .select('id, name, slot_breakfast, slot_lunch, slot_evening, slot_dinner')
        .single();

      if (error) throw error;

      return res.json({
        success: true,
        slots: {
          breakfast: data.slot_breakfast !== false,
          lunch: data.slot_lunch !== false,
          evening: data.slot_evening !== false,
          dinner: data.slot_dinner !== false,
        }
      });
    } catch (err) {
      console.error('[Delivery] PUT /restaurant-slots error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to update slot availability' });
    }
  }
);

// ─── GET /restaurant-slot-orders (Protected - Restaurant Owner) ─────────────
/**
 * Restaurant owner gets today's slot delivery orders grouped by slot.
 */
router.get(
  '/restaurant-slot-orders',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const supabase = getSupabase();
      const today = new Date().toISOString().split('T')[0];

      const { data: orders, error } = await supabase
        .from('orders')
        .select('id, customer_name, customer_phone, items, total_amount, status, delivery_slot, delivery_date, delivery_mode, created_at')
        .eq('restaurant_id', req.restaurantId)
        .eq('delivery_mode', 'slot')
        .gte('delivery_date', today)
        .order('delivery_slot', { ascending: true });

      if (error) throw error;

      // Group by slot
      const slotGroups = {};
      (orders || []).forEach(o => {
        const slot = o.delivery_slot || 'Unassigned';
        if (!slotGroups[slot]) slotGroups[slot] = { slot, orders: [], count: 0 };
        slotGroups[slot].orders.push(o);
        slotGroups[slot].count++;
      });

      return res.json({ success: true, data: Object.values(slotGroups) });
    } catch (err) {
      console.error('[Delivery] GET /restaurant-slot-orders error:', err.message);
      return res.status(500).json({ success: false, message: 'Failed to fetch slot orders' });
    }
  }
);

module.exports = router;
