/**
 * Admin Notifications Router — NIVA Backend
 * Mounted at: /api/admin/notifications
 *
 * Endpoints:
 *   GET  /broadcast/preview   — preview recipient counts before sending
 *   POST /broadcast           — compose & send a broadcast push notification
 *   GET  /broadcasts          — paginated broadcast history with delivery stats
 *
 * Authentication: Supabase JWT, admin role required.
 * Uses the service-role Supabase client so it can query customers / tokens
 * tables that have restricted RLS.
 *
 * Push delivery: delegates to customerPushService.sendBroadcastToCustomers
 * which handles FCM batch sending, invalid-token cleanup, and in-app record creation.
 *
 * Idempotency: each broadcast request must carry an idempotencyKey (UUID).
 * If the same key is submitted again (browser refresh, double-click), the
 * backend returns the existing broadcast record without resending.
 *
 * Customer selection (two-pass):
 *   Pass 1 — customers where college_id = target college UUID (paginated)
 *   Pass 2 — customers where college_id IS NULL but college text matches the
 *             college name (case-insensitive, paginated). This covers customers
 *             who registered before college_id was enforced (pre-migration 029)
 *             and whose free-text wasn't backfilled by migration 033.
 *
 * Both passes are paginated with explicit .range() calls to avoid the silent
 * 1000-row PostgREST truncation on large colleges.
 */

const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const customerPushService = require('../lib/customerPushService');

const router = express.Router();

// All routes require an authenticated admin
router.use(authenticateToken, requireRole('admin'));

// Row page size for paginating large customer or token queries.
// Set equal to PostgREST's default max_rows so each page fetches the maximum
// allowed without an explicit Prefer: count header.
const CUST_PAGE = 1000;

/**
 * Resolve all customer IDs for the given target college IDs and their names.
 *
 * Two passes per college:
 *   1. college_id = <uuid>  (paginated)
 *   2. college_id IS NULL AND college ILIKE '<name>'  (paginated, free-text fallback)
 *
 * Returns a deduplicated Set of customer UUIDs.
 */
async function resolveCustomerIds(supabase, targetColleges) {
  // targetColleges: Array<{ id: string, name: string }>
  const customerIdSet = new Set();

  for (const college of targetColleges) {
    // ── Pass 1: by college_id (the main, authoritative path) ─────────────────
    let page = 0, keepGoing = true;
    while (keepGoing) {
      const from = page * CUST_PAGE;
      const to   = from + CUST_PAGE - 1;
      const { data: custs, error: custErr } = await supabase
        .from('customers')
        .select('id')
        .eq('college_id', college.id)
        .range(from, to);

      if (custErr) {
        console.error(`[AdminNotif] customer page query (college_id=${college.id} page=${page}) error:`, custErr.message);
        break;
      }
      const batch = custs || [];
      batch.forEach(c => customerIdSet.add(c.id));
      keepGoing = batch.length === CUST_PAGE; // stop when page is not full
      page++;
    }

    // ── Pass 2: free-text fallback — catches older customers ─────────────────
    // Customers who set their college before college_id was enforced have
    // college_id = NULL but college = 'SRM University AP' (or similar). These
    // were missed by all previous broadcasts.
    page = 0; keepGoing = true;
    while (keepGoing) {
      const from = page * CUST_PAGE;
      const to   = from + CUST_PAGE - 1;
      const { data: custs, error: custErr } = await supabase
        .from('customers')
        .select('id')
        .is('college_id', null)
        .ilike('college', college.name) // case-insensitive exact match
        .range(from, to);

      if (custErr) {
        console.error(`[AdminNotif] customer free-text query (college=${college.name} page=${page}) error:`, custErr.message);
        break;
      }
      const batch = custs || [];
      batch.forEach(c => customerIdSet.add(c.id));
      keepGoing = batch.length === CUST_PAGE;
      page++;
    }
  }

  return customerIdSet;
}

/**
 * Resolve EVERY customer ID (paginated), independent of college mapping.
 *
 * Root-cause fix for "81 devices / 1 attempted": an all-customer broadcast must
 * reach every registered device. The previous "all" path iterated active
 * colleges and matched customers.college_id / free-text college name, so any
 * customer whose college_id was NULL and whose free-text didn't exactly match
 * an active college name (the majority, after the earlier college-mapping bugs)
 * was silently excluded — collapsing 81 eligible devices down to the handful of
 * cleanly-mapped customers. Targeting ALL customers restores the intended
 * audience; per-college broadcasts still use resolveCustomerIds().
 *
 * @returns {Promise<Set<string>>}
 */
async function resolveAllCustomerIds(supabase) {
  const ids = new Set();
  let page = 0, keepGoing = true;
  while (keepGoing) {
    const from = page * CUST_PAGE;
    const to   = from + CUST_PAGE - 1;
    const { data, error } = await supabase
      .from('customers')
      .select('id')
      .range(from, to);
    if (error) {
      console.error(`[AdminNotif] resolveAllCustomerIds (page=${page}) error:`, error.message);
      break;
    }
    const batch = data || [];
    batch.forEach(c => ids.add(c.id));
    keepGoing = batch.length === CUST_PAGE;
    page++;
  }
  return ids;
}

// ─── GET /broadcast/preview ───────────────────────────────────────────────────
/**
 * Preview how many customers and devices a broadcast would reach, without sending.
 * Useful for the admin to verify before committing to a send.
 *
 * Query params: { collegeId }  — college UUID, or 'all'
 *
 * Response: {
 *   success: true,
 *   customerCount,          — eligible customers found
 *   customersWithDevices,   — of those, how many have ≥1 active push token
 *   deviceCount,            — total unique active push tokens
 * }
 */
router.get('/broadcast/preview', async (req, res) => {
  try {
    const { collegeId } = req.query;
    if (!collegeId) {
      return res.status(400).json({ success: false, message: 'collegeId query param is required.' });
    }

    const isAllColleges = collegeId === 'all';
    if (!isAllColleges && !/^[0-9a-f-]{36}$/i.test(collegeId)) {
      return res.status(400).json({ success: false, message: 'Invalid college ID.' });
    }

    const supabase = getSupabase();

    // Resolve target colleges
    let targetColleges = [];
    if (isAllColleges) {
      const { data: colleges, error } = await supabase
        .from('colleges')
        .select('id, name')
        .eq('is_active', true);
      if (error) return res.status(500).json({ success: false, message: 'Failed to load colleges.' });
      targetColleges = colleges || [];
    } else {
      const { data: college, error } = await supabase
        .from('colleges')
        .select('id, name, is_active')
        .eq('id', collegeId)
        .single();
      if (error || !college) return res.status(404).json({ success: false, message: 'College not found.' });
      if (!college.is_active) return res.status(400).json({ success: false, message: 'College is inactive.' });
      targetColleges = [college];
    }

    if (targetColleges.length === 0) {
      return res.json({ success: true, customerCount: 0, customersWithDevices: 0, deviceCount: 0 });
    }

    const customerIdSet = isAllColleges
      ? await resolveAllCustomerIds(supabase)
      : await resolveCustomerIds(supabase, targetColleges);
    const customerIds   = Array.from(customerIdSet);

    if (customerIds.length === 0) {
      return res.json({ success: true, customerCount: 0, customersWithDevices: 0, deviceCount: 0 });
    }

    // Fetch token stats (customer_id included for per-customer device coverage)
    const TOKEN_BATCH = 1000;
    const tokenRows = [];
    for (let i = 0; i < customerIds.length; i += TOKEN_BATCH) {
      const chunk = customerIds.slice(i, i + TOKEN_BATCH);
      const { data, error } = await supabase
        .from('customer_device_tokens')
        .select('customer_id, push_token')
        .in('customer_id', chunk)
        .eq('is_active', true);
      if (!error) tokenRows.push(...(data || []));
    }

    const seenTokens = new Set();
    const deduped    = tokenRows.filter(r => {
      if (!r.push_token || seenTokens.has(r.push_token)) return false;
      seenTokens.add(r.push_token);
      return true;
    });

    const customersWithDevices = new Set(deduped.map(r => r.customer_id)).size;
    const deviceCount          = deduped.length;

    return res.json({
      success: true,
      customerCount: customerIds.length,
      customersWithDevices,
      deviceCount,
    });
  } catch (err) {
    console.error('[AdminNotif] GET /broadcast/preview error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal error.' });
  }
});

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
        .select('id, title, body, college_name, status, customer_count, customers_with_devices, device_count, success_count, failure_count, created_at, sent_at')
        .eq('idempotency_key', iKey)
        .maybeSingle();

      if (existing) {
        console.log(`[AdminNotif] Idempotent return for key=${iKey}, broadcast=${existing.id}`);
        return res.json({ success: true, broadcast: existing, duplicate: true });
      }
    }

    // ── Resolve target colleges ────────────────────────────────────────────────
    let collegeName    = null;
    let targetColleges = []; // Array<{ id, name }>

    if (isAllColleges) {
      collegeName = 'All Colleges';
      const { data: colleges, error: collErr } = await supabase
        .from('colleges')
        .select('id, name')
        .eq('is_active', true);
      if (collErr) throw new Error('Failed to load colleges: ' + collErr.message);
      targetColleges = colleges || [];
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
      collegeName    = college.name;
      targetColleges = [{ id: college.id, name: college.name }];
    }

    if (targetColleges.length === 0) {
      return res.status(400).json({ success: false, message: 'No active colleges found.' });
    }

    // ── Fetch eligible customer IDs (paginated, two-pass per college) ──────────
    // Pass 1: match by college_id column (authoritative).
    // Pass 2: match by free-text college name where college_id IS NULL
    //         (older customers set before college_id was enforced).
    // Both passes paginate via .range() to avoid PostgREST's silent 1000-row cap.
    // "All colleges" means ALL customers — not just cleanly college-mapped ones
    // (see resolveAllCustomerIds: the fix for the 81-devices/1-attempted bug).
    const customerIdSet = isAllColleges
      ? await resolveAllCustomerIds(supabase)
      : await resolveCustomerIds(supabase, targetColleges);
    const customerIds   = Array.from(customerIdSet);

    console.log(
      `[AdminNotif] Broadcast to "${collegeName}": ${customerIds.length} customers ` +
      `(pass-1=college_id, pass-2=free-text fallback)`
    );

    // ── Create broadcast record (status: pending) ─────────────────────────────
    const { data: broadcast, error: insertErr } = await supabase
      .from('notification_broadcasts')
      .insert({
        title:                titleTrimmed,
        body:                 bodyTrimmed,
        college_id:           isAllColleges ? null : collegeId,
        college_name:         collegeName,
        status:               'pending',
        customer_count:       customerIds.length,
        customers_with_devices: 0, // updated after send completes
        idempotency_key:      iKey,
        sent_by:              req.user.id,
        sent_by_email:        req.user.email || null,
      })
      .select('id, title, body, college_name, status, customer_count, customers_with_devices, created_at')
      .single();

    if (insertErr) {
      // 23505 = idempotency key already exists (race condition)
      if (insertErr.code === '23505') {
        const { data: dup } = await supabase
          .from('notification_broadcasts')
          .select('id, title, body, college_name, status, customer_count, customers_with_devices, device_count, success_count, failure_count, created_at, sent_at')
          .eq('idempotency_key', iKey)
          .maybeSingle();
        if (dup) return res.json({ success: true, broadcast: dup, duplicate: true });
      }
      throw new Error('Failed to create broadcast record: ' + insertErr.message);
    }

    // ── Send notifications ────────────────────────────────────────────────────
    const broadcastId = broadcast.id;
    let stats = { customerCount: 0, customersWithDevices: 0, deviceCount: 0, successCount: 0, failureCount: 0 };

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
        status:                 finalStatus,
        customer_count:         stats.customerCount,
        customers_with_devices: stats.customersWithDevices,
        device_count:           stats.deviceCount,
        success_count:          stats.successCount,
        failure_count:          stats.failureCount,
        sent_at:                new Date().toISOString(),
      })
      .eq('id', broadcastId)
      .select('id, title, body, college_name, status, customer_count, customers_with_devices, device_count, success_count, failure_count, created_at, sent_at')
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
        'id, title, body, college_name, status, customer_count, customers_with_devices, device_count, success_count, failure_count, sent_by_email, created_at, sent_at',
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
