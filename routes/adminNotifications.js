/**
 * Admin Notifications Router — NIVA Backend
 * Mounted at: /api/admin/notifications
 *
 * Endpoints:
 *   POST /broadcast    — compose & send a broadcast push notification
 *   GET  /broadcasts   — paginated broadcast history with delivery stats
 *
 * Authentication: Supabase JWT, admin role required.
 * Uses the service-role Supabase client so it can query customers / tokens
 * tables that have restricted RLS.
 *
 * Push delivery: delegates to customerPushService.sendBroadcastToCustomers
 * which handles Expo batch sending, invalid-token cleanup, and in-app record creation.
 *
 * Idempotency: each broadcast request must carry an idempotencyKey (UUID).
 * If the same key is submitted again (browser refresh, double-click), the
 * backend returns the existing broadcast record without resending.
 */

const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const customerPushService = require('../lib/customerPushService');

const router = express.Router();

// All routes require an authenticated admin
router.use(authenticateToken, requireRole('admin'));

// ─── POST /broadcast ──────────────────────────────────────────────────────────
/**
 * Send a broadcast push notification to customers in a college (or all colleges).
 *
 * Body: {
 *   title          string  — Notification title  (1–150 chars)
 *   body           string  — Notification message (1–1000 chars)
 *   collegeId      string  — College UUID, or 'all' for all active colleges
 *   idempotencyKey string  — Caller-generated UUID; prevents duplicate sends
 * }
 */
router.post('/broadcast', async (req, res) => {
  try {
    const { title, body, collegeId, idempotencyKey } = req.body;

    // ── Validation ─────────────────────────────────────────────────────────────
    const titleTrimmed = (title || '').trim();
    const bodyTrimmed  = (body  || '').trim();

    if (!titleTrimmed)              return res.status(400).json({ success: false, message: 'Title is required.' });
    if (titleTrimmed.length > 150)  return res.status(400).json({ success: false, message: 'Title must be 150 characters or fewer.' });
    if (!bodyTrimmed)               return res.status(400).json({ success: false, message: 'Message body is required.' });
    if (bodyTrimmed.length > 1000)  return res.status(400).json({ success: false, message: 'Message must be 1000 characters or fewer.' });
    if (!collegeId)                 return res.status(400).json({ success: false, message: 'College selection is required.' });

    const isAllColleges = collegeId === 'all';
    if (!isAllColleges && !/^[0-9a-f-]{36}$/i.test(collegeId)) {
      return res.status(400).json({ success: false, message: 'Invalid college ID.' });
    }

    // idempotency key is optional but strongly recommended
    const iKey = (idempotencyKey || '').trim() || null;

    const supabase = getSupabase();

    // ── Idempotency check ─────────────────────────────────────────────────────
    if (iKey) {
      const { data: existing } = await supabase
        .from('notification_broadcasts')
        .select('id, title, body, college_name, status, customer_count, device_count, success_count, failure_count, created_at, sent_at')
        .eq('idempotency_key', iKey)
        .maybeSingle();

      if (existing) {
        console.log(`[AdminNotif] Idempotent return for key=${iKey}, broadcast=${existing.id}`);
        return res.json({ success: true, broadcast: existing, duplicate: true });
      }
    }

    // ── Resolve college name ──────────────────────────────────────────────────
    let collegeName = null;
    let targetCollegeIds = []; // UUIDs to query customers by

    if (isAllColleges) {
      collegeName = 'All Colleges';
      // Fetch all active college IDs
      const { data: colleges, error: collErr } = await supabase
        .from('colleges')
        .select('id')
        .eq('is_active', true);
      if (collErr) throw new Error('Failed to load colleges: ' + collErr.message);
      targetCollegeIds = (colleges || []).map(c => c.id);
    } else {
      const { data: college, error: collErr } = await supabase
        .from('colleges')
        .select('id, name, is_active')
        .eq('id', collegeId)
        .single();
      if (collErr || !college) {
        return res.status(404).json({ success: false, message: 'College not found.' });
      }
      if (!college.is_active) {
        return res.status(400).json({ success: false, message: 'This college is inactive.' });
      }
      collegeName       = college.name;
      targetCollegeIds  = [college.id];
    }

    if (targetCollegeIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No active colleges found.' });
    }

    // ── Fetch eligible customer IDs ───────────────────────────────────────────
    // Customers who have a college_id matching one of the target colleges.
    // A customer may appear in multiple chunks — deduplicate via Set.
    const CUST_BATCH = 1000;
    const customerIdSet = new Set();

    for (let i = 0; i < targetCollegeIds.length; i += CUST_BATCH) {
      const chunk = targetCollegeIds.slice(i, i + CUST_BATCH);
      const { data: custs, error: custErr } = await supabase
        .from('customers')
        .select('id')
        .in('college_id', chunk);
      if (custErr) {
        console.error('[AdminNotif] customer query error:', custErr.message);
      } else {
        (custs || []).forEach(c => customerIdSet.add(c.id));
      }
    }

    const customerIds = Array.from(customerIdSet);
    console.log(`[AdminNotif] Broadcast to "${collegeName}": ${customerIds.length} customers`);

    // ── Create broadcast record (status: pending) ─────────────────────────────
    const { data: broadcast, error: insertErr } = await supabase
      .from('notification_broadcasts')
      .insert({
        title:           titleTrimmed,
        body:            bodyTrimmed,
        college_id:      isAllColleges ? null : collegeId,
        college_name:    collegeName,
        status:          'pending',
        customer_count:  customerIds.length,
        idempotency_key: iKey,
        sent_by:         req.user.id,
        sent_by_email:   req.user.email || null,
      })
      .select('id, title, body, college_name, status, customer_count, created_at')
      .single();

    if (insertErr) {
      // 23505 = idempotency key already exists (race condition)
      if (insertErr.code === '23505') {
        const { data: dup } = await supabase
          .from('notification_broadcasts')
          .select('id, title, body, college_name, status, customer_count, device_count, success_count, failure_count, created_at, sent_at')
          .eq('idempotency_key', iKey)
          .maybeSingle();
        if (dup) return res.json({ success: true, broadcast: dup, duplicate: true });
      }
      throw new Error('Failed to create broadcast record: ' + insertErr.message);
    }

    // ── Send notifications (async from broadcast record creation) ─────────────
    const broadcastId = broadcast.id;
    let stats = { customerCount: 0, deviceCount: 0, successCount: 0, failureCount: 0 };

    if (customerIds.length > 0) {
      try {
        stats = await customerPushService.sendBroadcastToCustomers({
          broadcastId,
          customerIds,
          title:  titleTrimmed,
          body:   bodyTrimmed,
        });
      } catch (sendErr) {
        console.error('[AdminNotif] sendBroadcastToCustomers error:', sendErr.message);
        // Update broadcast status to 'failed' and still return a response
        await supabase
          .from('notification_broadcasts')
          .update({ status: 'failed', sent_at: new Date().toISOString() })
          .eq('id', broadcastId);

        return res.json({
          success:   false,
          message:   'Notifications could not be sent. Please try again.',
          broadcast: { ...broadcast, status: 'failed' },
        });
      }
    }

    // ── Update broadcast with final delivery statistics ───────────────────────
    const finalStatus = stats.failureCount > 0 && stats.successCount === 0 ? 'failed'
                      : stats.failureCount > 0 ? 'partial'
                      : 'sent';

    const { data: updatedBroadcast } = await supabase
      .from('notification_broadcasts')
      .update({
        status:         finalStatus,
        customer_count: stats.customerCount,
        device_count:   stats.deviceCount,
        success_count:  stats.successCount,
        failure_count:  stats.failureCount,
        sent_at:        new Date().toISOString(),
      })
      .eq('id', broadcastId)
      .select('id, title, body, college_name, status, customer_count, device_count, success_count, failure_count, created_at, sent_at')
      .single();

    return res.json({
      success:   true,
      broadcast: updatedBroadcast || { ...broadcast, ...stats, status: finalStatus },
      stats,
    });
  } catch (err) {
    console.error('[AdminNotif] POST /broadcast unexpected error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal error. Please try again.' });
  }
});

// ─── GET /broadcasts ──────────────────────────────────────────────────────────
/**
 * Paginated broadcast history. Newest first.
 * Query params: page (default 1), pageSize (default 20, max 50)
 */
router.get('/broadcasts', async (req, res) => {
  try {
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
    const offset   = (page - 1) * pageSize;

    const supabase = getSupabase();

    const { data, error, count } = await supabase
      .from('notification_broadcasts')
      .select(
        'id, title, body, college_name, status, customer_count, device_count, success_count, failure_count, sent_by_email, created_at, sent_at',
        { count: 'exact' }
      )
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (error) {
      console.error('[AdminNotif] GET /broadcasts error:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to fetch broadcast history.' });
    }

    return res.json({
      success:    true,
      broadcasts: data || [],
      total:      count || 0,
      page,
      pageSize,
      hasMore:    (offset + pageSize) < (count || 0),
    });
  } catch (err) {
    console.error('[AdminNotif] GET /broadcasts unexpected error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal error.' });
  }
});

module.exports = router;
