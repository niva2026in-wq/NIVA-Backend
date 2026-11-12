/**
 * Payment reconciliation — the browser-independent safety net of last resort.
 *
 * Context: the Razorpay webhook is the server-authoritative order creator and
 * the client verify/recover calls are backups. All of them funnel through the
 * SAME idempotent creator, lib/paymentService.createOrderFromCapturedPayment.
 * Reconciliation does not introduce a new order-creation path — it REPLAYS that
 * exact creator for captured payments whose order was never created (e.g. the
 * webhook was mis-delivered and the customer closed the browser before verify
 * ran). Because it calls the same function, it can never produce a different or
 * "fake" order than a healthy webhook would have.
 *
 * Safety invariants:
 *   • A payment is only acted on after Razorpay's server-side API confirms it is
 *     actually `captured`. The stored intent is never trusted as proof of money.
 *   • Order creation is idempotent by orders.payment_id — a replay returns the
 *     existing order instead of creating a second one.
 *   • Amount mismatches and intents that belong to a dedicated endpoint
 *     (external_cod) are NEVER auto-finalized — they are flagged in
 *     payment_issues for manual investigation / refund review.
 *   • No external Razorpay call happens inside a DB transaction.
 */
const { getSupabase } = require('./supabase');
const {
  createOrderFromCapturedPayment,
  getOrderByPaymentId,
} = require('./paymentService');
const { recordPaymentIssue } = require('./paymentAudit');
const { notifyOrderPlaced } = require('./orderNotify');

// Default collaborators. Dependency injection (the optional `deps` arg on the
// reconcile functions) lets tests substitute these without module mocking and
// keeps production wiring to the real implementations.
const DEFAULT_DEPS = {
  getSupabase,
  createOrderFromCapturedPayment,
  getOrderByPaymentId,
  recordPaymentIssue,
  notifyOrderPlaced,
};

function nowIso() {
  return new Date().toISOString();
}

/** Pick the most relevant payment on a Razorpay order (captured wins). */
function pickRelevantPayment(payments) {
  const items = (payments && payments.items) || [];
  const captured = items.find((p) => p.status === 'captured');
  if (captured) return { payment: captured, state: 'captured' };
  const authorized = items.find((p) => p.status === 'authorized');
  if (authorized) return { payment: authorized, state: 'authorized' };
  return { payment: null, state: items.length ? items[0].status : 'none' };
}

/**
 * Reconcile a single payment intent (by its Razorpay order id).
 * Returns a structured result describing the action taken. Never throws for the
 * "expected" cases (no capture, amount mismatch, dedicated endpoint) — those are
 * returned as outcomes so the batch caller can tally them.
 */
async function reconcileSingle({ razorpay, razorpayOrderId, source = 'reconcile', deps = DEFAULT_DEPS }) {
  const {
    getSupabase: _getSupabase,
    createOrderFromCapturedPayment: _createOrder,
    getOrderByPaymentId: _getOrderByPaymentId,
    recordPaymentIssue: _recordPaymentIssue,
    notifyOrderPlaced: _notifyOrderPlaced,
  } = { ...DEFAULT_DEPS, ...deps };
  const supabase = _getSupabase();

  // 1. Ask Razorpay what ACTUALLY happened to this order. Never trust the
  //    stored intent as proof that money was received.
  let payments;
  try {
    payments = await razorpay.orders.fetchPayments(razorpayOrderId);
  } catch (e) {
    return { razorpayOrderId, action: 'razorpay_fetch_failed', error: e.message };
  }

  const { payment, state } = pickRelevantPayment(payments);

  if (!payment || state !== 'captured') {
    // No money captured → there is nothing to recover. Authorized-but-not-
    // captured follows the normal capture policy and is intentionally left alone.
    return { razorpayOrderId, action: state === 'authorized' ? 'authorized_not_captured' : 'no_capture' };
  }

  const paymentId = payment.id;

  // 2. Already has an order for this captured payment? Idempotent short-circuit.
  const existing = await _getOrderByPaymentId(paymentId);
  if (existing) {
    await supabase
      .from('pending_orders')
      .update({ status: 'paid', payment_id: paymentId, updated_at: nowIso() })
      .eq('razorpay_order_id', razorpayOrderId);
    return { razorpayOrderId, paymentId, orderId: existing.id, action: 'already_ordered' };
  }

  // 3. Replay the exact idempotent creator the webhook uses.
  let result;
  try {
    result = await _createOrder({
      paymentId,
      razorpayOrderId,
      paidPaise: payment.amount,
      source,
    });
  } catch (e) {
    await _recordPaymentIssue({
      paymentId,
      razorpayOrderId,
      issueType: 'reconcile_insert_failed',
      detail: { error: e.message },
    });
    return { razorpayOrderId, paymentId, action: 'insert_failed', error: e.message };
  }

  // Intent belongs to a dedicated endpoint (e.g. NIVA Deliveries external COD).
  // Do NOT build a generic order for it — flag for the correct handler.
  if (result.skipped) {
    await _recordPaymentIssue({
      paymentId,
      razorpayOrderId,
      issueType: 'reconcile_needs_dedicated_endpoint',
      detail: { reason: 'external_cod_or_dedicated_flow' },
    });
    return { razorpayOrderId, paymentId, action: 'skipped_dedicated_endpoint' };
  }

  if (result.error === 'amount_mismatch') {
    await _recordPaymentIssue({
      paymentId,
      razorpayOrderId,
      issueType: 'reconcile_amount_mismatch',
      detail: { paidPaise: payment.amount },
    });
    return { razorpayOrderId, paymentId, action: 'amount_mismatch' };
  }

  if (result.error === 'no_pending_order') {
    await _recordPaymentIssue({
      paymentId,
      razorpayOrderId,
      issueType: 'reconcile_no_pending_order',
      detail: { paidPaise: payment.amount },
    });
    return { razorpayOrderId, paymentId, action: 'no_pending_order' };
  }

  if (!result.order) {
    await _recordPaymentIssue({
      paymentId,
      razorpayOrderId,
      issueType: 'reconcile_insert_failed',
      detail: { paidPaise: payment.amount },
    });
    return { razorpayOrderId, paymentId, action: 'insert_failed' };
  }

  // Only a brand-new order fires the placed notification (idempotent replays
  // of an existing order must not re-notify). notifyOrderPlaced swallows errors.
  if (result.created) {
    await _notifyOrderPlaced(result.order, { source });
  }

  return {
    razorpayOrderId,
    paymentId,
    orderId: result.order.id,
    action: result.created ? 'recovered' : 'already_ordered',
  };
}

/**
 * Batch reconciliation. Scans payment intents that are still 'pending' (never
 * finalized), old enough that the webhook + verify should already have run, and
 * within a bounded lookback window. For each, confirms the Razorpay capture and
 * replays idempotent order creation.
 *
 * Bounded by `limit` and a soft `timeBudgetMs` so it is safe under a serverless
 * (Vercel) function timeout — leftover intents are simply picked up on the next
 * run.
 */
async function reconcileStuckPayments({
  razorpay,
  limit = 50,
  minAgeMinutes = 10,
  lookbackHours = 72,
  timeBudgetMs = 50000,
  deps = DEFAULT_DEPS,
} = {}) {
  const mergedDeps = { ...DEFAULT_DEPS, ...deps };
  const supabase = mergedDeps.getSupabase();
  const startedAt = Date.now();

  const olderThan = new Date(startedAt - minAgeMinutes * 60 * 1000).toISOString();
  const lookbackFrom = new Date(startedAt - lookbackHours * 60 * 60 * 1000).toISOString();

  const summary = {
    scanned: 0,
    recovered: 0,
    alreadyOrdered: 0,
    notCaptured: 0,
    skipped: 0,
    flagged: 0,
    errors: 0,
    truncated: false,
    items: [],
  };

  const { data: stuck, error } = await supabase
    .from('pending_orders')
    .select('razorpay_order_id, payment_type, status, created_at')
    .eq('status', 'pending')
    .lt('created_at', olderThan)
    .gt('created_at', lookbackFrom)
    .order('created_at', { ascending: true })
    .limit(limit);

  if (error) {
    return { ...summary, error: error.message };
  }

  for (const row of stuck || []) {
    if (Date.now() - startedAt > timeBudgetMs) {
      summary.truncated = true;
      break;
    }
    if (!row.razorpay_order_id) continue;

    summary.scanned++;
    const r = await reconcileSingle({ razorpay, razorpayOrderId: row.razorpay_order_id, deps: mergedDeps });
    summary.items.push(r);

    switch (r.action) {
      case 'recovered':
        summary.recovered++;
        break;
      case 'already_ordered':
        summary.alreadyOrdered++;
        break;
      case 'no_capture':
      case 'authorized_not_captured':
        summary.notCaptured++;
        break;
      case 'skipped_dedicated_endpoint':
        summary.skipped++;
        break;
      case 'amount_mismatch':
      case 'no_pending_order':
        summary.flagged++;
        break;
      default:
        summary.errors++;
    }
  }

  summary.durationMs = Date.now() - startedAt;
  return summary;
}

/**
 * True when the request is an authorized reconciliation trigger:
 *   • Vercel Cron sends `Authorization: Bearer <CRON_SECRET>` when CRON_SECRET
 *     is set in the project env.
 *   • An external scheduler may instead send `x-reconcile-secret: <secret>`.
 * Either secret env var (CRON_SECRET or RECONCILE_CRON_SECRET) is accepted.
 * If NO secret is configured, the endpoint is treated as locked (returns false)
 * so it can never run unauthenticated.
 */
function isAuthorizedReconcileRequest(req) {
  const configured = process.env.CRON_SECRET || process.env.RECONCILE_CRON_SECRET;
  if (!configured) return false;

  const auth = req.headers['authorization'] || '';
  if (auth === `Bearer ${configured}`) return true;

  const headerSecret = req.headers['x-reconcile-secret'];
  if (headerSecret && headerSecret === configured) return true;

  return false;
}

/**
 * HTTP entry for the scheduled / cron trigger. Secured by a shared secret so it
 * can never be used by an anonymous caller to drive arbitrary payment
 * processing. (Admin-initiated reconciliation uses the admin-authenticated
 * routes instead.)
 */
async function handleReconcileCron(req, res, { razorpay }) {
  if (!isAuthorizedReconcileRequest(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }

  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const result = await reconcileStuckPayments({ razorpay, limit });
    console.log('[RECONCILE] cron run', {
      scanned: result.scanned,
      recovered: result.recovered,
      flagged: result.flagged,
      errors: result.errors,
      truncated: result.truncated,
    });
    return res.json({ success: true, ...result });
  } catch (e) {
    console.error('[RECONCILE] cron failed:', e.message);
    return res.status(500).json({ success: false, message: 'Reconciliation failed', error: e.message });
  }
}

module.exports = {
  pickRelevantPayment,
  reconcileSingle,
  reconcileStuckPayments,
  isAuthorizedReconcileRequest,
  handleReconcileCron,
};
