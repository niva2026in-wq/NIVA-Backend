/**
 * Customer Notifications Router — NIVA Backend
 * Mounted at: /api/notifications
 *
 * Endpoints:
 *   GET    /              — paginated notification list (newest first) + unread count
 *   PUT    /:id/read      — mark a single notification as read
 *   PUT    /read-all      — mark ALL unread notifications as read
 *   DELETE /:id           — soft-delete a notification (sets is_deleted = true)
 *
 * Authentication: Supabase JWT via authenticateToken.
 * Customer identity is ALWAYS derived from req.user.id (the Supabase auth UID),
 * never from request body — customers can only manage their own notifications.
 *
 * Token registration is handled separately in routes/mobile.js.
 */

const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken } = require('../middleware/auth');

const router = express.Router();

// ─── GET /api/notifications ───────────────────────────────────────────────────
/**
 * Returns paginated notifications for the authenticated customer, plus the
 * unread count. Newest first. Excludes soft-deleted rows.
 *
 * Query params:
 *   page     (default 1)   — 1-based page number
 *   pageSize (default 20)  — notifications per page (max 50)
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const customerId = req.user.id;
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
    const offset   = (page - 1) * pageSize;

    const supabase = getSupabase();

    // Fetch notifications + total count in one query
    const { data, error, count } = await supabase
      .from('customer_notifications')
      .select('id, order_id, order_number, restaurant_name, type, title, body, is_read, created_at', { count: 'exact' })
      .eq('customer_id', customerId)
      .eq('is_deleted', false)
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (error) {
      console.error('[Notifications] GET / error:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to fetch notifications' });
    }

    // Unread count
    const { count: unreadCount, error: unreadErr } = await supabase
      .from('customer_notifications')
      .select('id', { count: 'exact', head: true })
      .eq('customer_id', customerId)
      .eq('is_deleted', false)
      .eq('is_read', false);

    if (unreadErr) {
      console.error('[Notifications] unread count error:', unreadErr.message);
    }

    return res.json({
      success: true,
      notifications: data || [],
      unreadCount:   unreadCount || 0,
      total:         count || 0,
      page,
      pageSize,
      hasMore:       (offset + pageSize) < (count || 0),
    });
  } catch (err) {
    console.error('[Notifications] GET / unexpected error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
});

// ─── PUT /api/notifications/read-all ─────────────────────────────────────────
/**
 * Mark ALL unread notifications as read for the authenticated customer.
 * Returns the number of notifications updated.
 */
router.put('/read-all', authenticateToken, async (req, res) => {
  try {
    const customerId = req.user.id;
    const supabase = getSupabase();

    const { error, count } = await supabase
      .from('customer_notifications')
      .update({ is_read: true })
      .eq('customer_id', customerId)
      .eq('is_deleted', false)
      .eq('is_read', false);

    if (error) {
      console.error('[Notifications] PUT /read-all error:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to mark all as read' });
    }

    return res.json({ success: true, updated: count || 0 });
  } catch (err) {
    console.error('[Notifications] PUT /read-all unexpected error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
});

// ─── PUT /api/notifications/:id/read ─────────────────────────────────────────
/**
 * Mark a single notification as read.
 * Verifies ownership before updating — customers can only mark their own.
 */
router.put('/:id/read', authenticateToken, async (req, res) => {
  try {
    const customerId = req.user.id;
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ success: false, message: 'Notification ID required' });
    }

    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('customer_notifications')
      .update({ is_read: true })
      .eq('id', id)
      .eq('customer_id', customerId)   // ownership check
      .eq('is_deleted', false)
      .select('id')
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('[Notifications] PUT /:id/read unexpected error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
});

// ─── DELETE /api/notifications/:id ───────────────────────────────────────────
/**
 * Soft-delete a notification (sets is_deleted = true).
 * Verifies ownership. Never permanently deletes records.
 */
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const customerId = req.user.id;
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ success: false, message: 'Notification ID required' });
    }

    const supabase = getSupabase();

    const { data, error } = await supabase
      .from('customer_notifications')
      .update({ is_deleted: true })
      .eq('id', id)
      .eq('customer_id', customerId)   // ownership check
      .select('id')
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('[Notifications] DELETE /:id unexpected error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
});

module.exports = router;
