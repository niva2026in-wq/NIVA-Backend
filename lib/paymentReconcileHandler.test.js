import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  pickRelevantPayment,
  reconcileSingle,
  isAuthorizedReconcileRequest,
} from './paymentReconcileHandler.js';

/**
 * These tests drive the reconciliation DECISION logic deterministically via
 * dependency injection (the `deps` arg) — no DB, no network, no module mocking.
 */

/** Supabase stub whose pending_orders.update().eq() resolves successfully. */
function mockSupabase() {
  return {
    from: vi.fn().mockReturnValue({
      update: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ data: null, error: null }),
      }),
    }),
  };
}

function makeDeps(overrides = {}) {
  return {
    getSupabase: vi.fn(() => mockSupabase()),
    createOrderFromCapturedPayment: vi.fn(),
    getOrderByPaymentId: vi.fn().mockResolvedValue(null),
    recordPaymentIssue: vi.fn().mockResolvedValue(undefined),
    notifyOrderPlaced: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function razorpayWith(items) {
  return { orders: { fetchPayments: vi.fn().mockResolvedValue({ items }) } };
}

describe('pickRelevantPayment', () => {
  it('prefers a captured payment over authorized', () => {
    const r = pickRelevantPayment({ items: [
      { id: 'p1', status: 'authorized' },
      { id: 'p2', status: 'captured' },
    ]});
    expect(r.state).toBe('captured');
    expect(r.payment.id).toBe('p2');
  });

  it('falls back to authorized when nothing is captured', () => {
    const r = pickRelevantPayment({ items: [{ id: 'p1', status: 'authorized' }] });
    expect(r.state).toBe('authorized');
  });

  it('reports none for empty / null payment lists', () => {
    expect(pickRelevantPayment({ items: [] }).state).toBe('none');
    expect(pickRelevantPayment(null).state).toBe('none');
  });
});

describe('reconcileSingle', () => {
  const razorpayOrderId = 'order_ABC';

  it('does nothing when no payment was captured', async () => {
    const deps = makeDeps();
    const r = await reconcileSingle({ razorpay: razorpayWith([]), razorpayOrderId, deps });
    expect(r.action).toBe('no_capture');
    expect(deps.createOrderFromCapturedPayment).not.toHaveBeenCalled();
  });

  it('leaves authorized-but-not-captured alone (capture policy)', async () => {
    const deps = makeDeps();
    const razorpay = razorpayWith([{ id: 'pay_1', status: 'authorized', amount: 5000 }]);
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(r.action).toBe('authorized_not_captured');
    expect(deps.createOrderFromCapturedPayment).not.toHaveBeenCalled();
  });

  it('is idempotent: returns the existing order without creating a second', async () => {
    const deps = makeDeps({ getOrderByPaymentId: vi.fn().mockResolvedValue({ id: 'order-uuid-1' }) });
    const razorpay = razorpayWith([{ id: 'pay_2', status: 'captured', amount: 5000 }]);
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(r.action).toBe('already_ordered');
    expect(r.orderId).toBe('order-uuid-1');
    expect(deps.createOrderFromCapturedPayment).not.toHaveBeenCalled();
  });

  it('recovers a captured payment that has no order, and notifies once', async () => {
    const deps = makeDeps({
      createOrderFromCapturedPayment: vi.fn().mockResolvedValue({ order: { id: 'new-order' }, created: true }),
    });
    const razorpay = razorpayWith([{ id: 'pay_3', status: 'captured', amount: 12000 }]);
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(deps.createOrderFromCapturedPayment).toHaveBeenCalledWith(expect.objectContaining({
      paymentId: 'pay_3', razorpayOrderId, paidPaise: 12000,
    }));
    expect(r.action).toBe('recovered');
    expect(r.orderId).toBe('new-order');
    expect(deps.notifyOrderPlaced).toHaveBeenCalledTimes(1);
  });

  it('does NOT re-notify when the creator reports an already-existing order', async () => {
    const deps = makeDeps({
      createOrderFromCapturedPayment: vi.fn().mockResolvedValue({ order: { id: 'dup-order' }, created: false, duplicate: true }),
    });
    const razorpay = razorpayWith([{ id: 'pay_4', status: 'captured', amount: 12000 }]);
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(r.action).toBe('already_ordered');
    expect(deps.notifyOrderPlaced).not.toHaveBeenCalled();
  });

  it('flags external_cod (dedicated-endpoint) intents instead of force-creating', async () => {
    const deps = makeDeps({
      createOrderFromCapturedPayment: vi.fn().mockResolvedValue({ order: null, created: false, skipped: true }),
    });
    const razorpay = razorpayWith([{ id: 'pay_5', status: 'captured', amount: 900 }]);
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(r.action).toBe('skipped_dedicated_endpoint');
    expect(deps.recordPaymentIssue).toHaveBeenCalledWith(expect.objectContaining({
      issueType: 'reconcile_needs_dedicated_endpoint',
    }));
  });

  it('flags an amount mismatch rather than finalizing', async () => {
    const deps = makeDeps({
      createOrderFromCapturedPayment: vi.fn().mockResolvedValue({ order: null, created: false, error: 'amount_mismatch' }),
    });
    const razorpay = razorpayWith([{ id: 'pay_6', status: 'captured', amount: 100 }]);
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(r.action).toBe('amount_mismatch');
    expect(deps.recordPaymentIssue).toHaveBeenCalledWith(expect.objectContaining({
      issueType: 'reconcile_amount_mismatch',
    }));
    expect(deps.notifyOrderPlaced).not.toHaveBeenCalled();
  });

  it('records an issue when capture is confirmed but there is no pending intent', async () => {
    const deps = makeDeps({
      createOrderFromCapturedPayment: vi.fn().mockResolvedValue({ order: null, created: false, error: 'no_pending_order' }),
    });
    const razorpay = razorpayWith([{ id: 'pay_7', status: 'captured', amount: 5000 }]);
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(r.action).toBe('no_pending_order');
    expect(deps.recordPaymentIssue).toHaveBeenCalledWith(expect.objectContaining({
      issueType: 'reconcile_no_pending_order',
    }));
  });

  it('handles a Razorpay fetch failure without throwing', async () => {
    const deps = makeDeps();
    const razorpay = { orders: { fetchPayments: vi.fn().mockRejectedValue(new Error('network')) } };
    const r = await reconcileSingle({ razorpay, razorpayOrderId, deps });
    expect(r.action).toBe('razorpay_fetch_failed');
    expect(deps.createOrderFromCapturedPayment).not.toHaveBeenCalled();
  });
});

describe('isAuthorizedReconcileRequest', () => {
  const OLD = { CRON_SECRET: process.env.CRON_SECRET, RECONCILE_CRON_SECRET: process.env.RECONCILE_CRON_SECRET };
  beforeEach(() => {
    delete process.env.CRON_SECRET;
    delete process.env.RECONCILE_CRON_SECRET;
  });
  afterEach(() => {
    if (OLD.CRON_SECRET === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = OLD.CRON_SECRET;
    if (OLD.RECONCILE_CRON_SECRET === undefined) delete process.env.RECONCILE_CRON_SECRET; else process.env.RECONCILE_CRON_SECRET = OLD.RECONCILE_CRON_SECRET;
  });

  it('denies when no secret is configured (locked by default)', () => {
    expect(isAuthorizedReconcileRequest({ headers: {} })).toBe(false);
    expect(isAuthorizedReconcileRequest({ headers: { authorization: 'Bearer anything' } })).toBe(false);
  });

  it('accepts the Vercel Cron Bearer token matching CRON_SECRET', () => {
    process.env.CRON_SECRET = 's3cr3t';
    expect(isAuthorizedReconcileRequest({ headers: { authorization: 'Bearer s3cr3t' } })).toBe(true);
    expect(isAuthorizedReconcileRequest({ headers: { authorization: 'Bearer wrong' } })).toBe(false);
  });

  it('accepts an x-reconcile-secret header matching the configured secret', () => {
    process.env.RECONCILE_CRON_SECRET = 'abc123';
    expect(isAuthorizedReconcileRequest({ headers: { 'x-reconcile-secret': 'abc123' } })).toBe(true);
    expect(isAuthorizedReconcileRequest({ headers: { 'x-reconcile-secret': 'nope' } })).toBe(false);
  });
});
