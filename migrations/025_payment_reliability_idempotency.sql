-- ============================================================================
-- 025_payment_reliability_idempotency.sql
-- ----------------------------------------------------------------------------
-- PURPOSE
--   Make the payment-to-order reliability guarantees that the application code
--   ALREADY ASSUMES actually exist in the database. Historically these lived in
--   loose, un-numbered root files (CRITICAL_MIGRATION.sql, payment_audit_
--   migration.sql, NIVA-COMPLETE-SQL.sql) that may never have been applied to
--   production. If the UNIQUE guarantee on orders.payment_id is missing, the
--   idempotency the code relies on (duplicate-key 23505) silently degrades to a
--   racy check-then-insert, and the audit/dedup tables may not exist at all.
--
--   This migration is fully IDEMPOTENT (safe to run repeatedly) and NEVER aborts
--   the whole run: the one operation that can legitimately fail on dirty data
--   (building the UNIQUE index when duplicates already exist) is wrapped so it
--   raises a clear WARNING instead of crashing.
--
-- WHAT IT GUARANTEES
--   1. orders.payment_id UNIQUE  → one captured payment ⇒ at most one order.
--   2. webhook_events table      → webhook delivery de-duplication.
--   3. payment_issues table      → visibility for captured-but-lost payments.
--   4. pending_orders columns    → fields the reconciliation flow reads.
--   5. payment_reconciliation view → single pane for admins / the cron.
-- ============================================================================

-- ─── 1. orders: columns the payment paths write ─────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_id        TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS webhook_verified  BOOLEAN DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at           TIMESTAMPTZ;

-- customer_* must be nullable: the webhook / reconciliation paths create orders
-- from the server without a browser session supplying these fields.
ALTER TABLE orders ALTER COLUMN customer_id    DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN customer_name  DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN customer_email DROP NOT NULL;

-- Fast lookups used by getOrderByPaymentId() and the reconciliation join.
CREATE INDEX IF NOT EXISTS idx_orders_payment_id       ON orders(payment_id);
CREATE INDEX IF NOT EXISTS idx_orders_razorpay_order_id ON orders(razorpay_order_id);

-- ─── 2. orders.payment_id UNIQUE — the core idempotency guarantee ───────────
-- A partial unique index: enforced only when payment_id IS NOT NULL, so legacy
-- / COD-less rows with NULL payment_id never conflict. Two concurrent inserts of
-- the SAME captured payment now collapse to one row (the loser gets 23505 and
-- the code returns the already-created order).
--
-- If duplicates already exist (because this guarantee was missing in prod), the
-- CREATE fails with unique_violation. We trap it and WARN rather than abort, so
-- the rest of the migration still applies. Clean the duplicates (query at the
-- bottom of this file) and re-run to finish enforcing uniqueness.
DO $$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_payment_id_unique
      ON orders (payment_id)
      WHERE payment_id IS NOT NULL;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE WARNING
        'idx_orders_payment_id_unique NOT created: duplicate orders.payment_id values exist. '
        'Resolve duplicates (see DIAGNOSTIC query at the end of this file) and re-run this migration.';
    WHEN others THEN
      RAISE WARNING 'idx_orders_payment_id_unique could not be created: %', SQLERRM;
  END;
END $$;

-- ─── 3. webhook_events — idempotent webhook delivery de-duplication ─────────
CREATE TABLE IF NOT EXISTS webhook_events (
  id           TEXT PRIMARY KEY,                 -- Razorpay x-razorpay-event-id / body.id
  event        TEXT NOT NULL,
  payment_id   TEXT,
  status       TEXT NOT NULL DEFAULT 'completed',
  detail       TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── 4. payment_issues — audit trail for anything that needs attention ──────
CREATE TABLE IF NOT EXISTS payment_issues (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id        TEXT,
  razorpay_order_id TEXT,
  issue_type        TEXT NOT NULL,                -- no_pending_order | amount_mismatch | reconcile_* ...
  detail            TEXT,
  resolved          BOOLEAN DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_issues_payment_id ON payment_issues(payment_id);
CREATE INDEX IF NOT EXISTS idx_payment_issues_unresolved ON payment_issues(resolved) WHERE resolved = FALSE;

-- ─── 5. pending_orders — fields the reconciliation flow reads ───────────────
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS payment_id   TEXT;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS payment_type TEXT;       -- NULL=prepaid | cod_advance | external_cod
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS actual_paid  NUMERIC(10,2);
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS updated_at   TIMESTAMPTZ DEFAULT now();

-- One pending intent per Razorpay order (the create-order upsert relies on this).
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_orders_razorpay_order_id
  ON pending_orders(razorpay_order_id);

-- Scan index for the reconciliation cron: "pending intents, oldest first".
CREATE INDEX IF NOT EXISTS idx_pending_orders_status_created
  ON pending_orders(status, created_at);

-- ─── 6. payment_reconciliation — read-only view for admins & the cron ───────
-- Joins every payment intent to its order (if any) and classifies the state so
-- a captured-but-lost payment is immediately visible.
CREATE OR REPLACE VIEW payment_reconciliation AS
SELECT
  p.razorpay_order_id,
  p.customer_id,
  p.final_amount,
  p.actual_paid,
  p.payment_type,
  p.status                           AS pending_status,
  p.created_at                       AS intent_created_at,
  p.updated_at                       AS intent_updated_at,
  o.id                               AS order_id,
  o.payment_id                       AS razorpay_payment_id,
  o.status                           AS order_status,
  o.total_amount                     AS order_total,
  o.webhook_verified,
  CASE
    WHEN o.id IS NOT NULL                        THEN 'order_created'
    WHEN p.status = 'amount_mismatch'            THEN 'amount_mismatch'
    WHEN p.status = 'paid'  AND o.id IS NULL     THEN 'paid_no_order'
    WHEN p.status = 'pending'                    THEN 'awaiting_or_stuck'
    ELSE 'unknown'
  END                                AS reconciliation_state
FROM pending_orders p
LEFT JOIN orders o ON o.razorpay_order_id = p.razorpay_order_id;

-- ============================================================================
-- DIAGNOSTIC: find duplicate payment_ids that block the UNIQUE index (step 2).
-- Resolve these (keep the earliest valid order, delete/merge the rest) then
-- re-run this migration so idx_orders_payment_id_unique is created.
-- ----------------------------------------------------------------------------
--   SELECT payment_id, COUNT(*) AS n, array_agg(id ORDER BY created_at) AS order_ids
--   FROM orders
--   WHERE payment_id IS NOT NULL
--   GROUP BY payment_id
--   HAVING COUNT(*) > 1;
-- ============================================================================
