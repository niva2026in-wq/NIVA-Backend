-- ============================================================================
-- MIGRATION 016: NIVA Foods COD Advance
-- ============================================================================
-- PURPOSE:
--   Support the new NIVA Foods COD advance payment flow where the customer
--   pays a small advance online (Rs.9 or 3% of food value) and the remainder
--   is collected at the door by the restaurant / delivery partner.
--
-- CHANGES:
--   orders table:
--     cod_advance          DECIMAL  — amount the customer paid online (the advance)
--     remaining_to_collect DECIMAL  — food_amount - cod_advance (partner collects)
--
--   pending_orders table:
--     payment_type         TEXT     — 'cod_advance' for NIVA Foods COD orders,
--                                     NULL / 'prepaid' for regular prepaid orders
--
-- SAFETY: All statements use IF NOT EXISTS / safe defaults. Idempotent re-runs.
-- RUN IN: Supabase SQL Editor (https://app.supabase.com -> SQL Editor)
-- ============================================================================

-- ── orders table ─────────────────────────────────────────────────────────────

-- Amount the customer already paid online (the Razorpay advance).
-- For prepaid orders this is NULL / 0 (not used).
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cod_advance DECIMAL(10, 2) DEFAULT 0;

-- Amount the partner/restaurant must collect at the door.
-- = food_amount - cod_advance  (calculated by backend, stored for display).
-- For prepaid orders this is NULL / 0 (not used).
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS remaining_to_collect DECIMAL(10, 2) DEFAULT 0;

-- ── pending_orders table ──────────────────────────────────────────────────────

-- Distinguishes COD advance pending orders from regular prepaid pending orders.
-- Values:
--   NULL or omitted  — regular prepaid order (existing behaviour)
--   'cod_advance'    — NIVA Foods COD order; verify-foods-cod-advance handles it
ALTER TABLE pending_orders
  ADD COLUMN IF NOT EXISTS payment_type TEXT DEFAULT NULL;

-- ── Indexes for efficient lookups ─────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_pending_orders_payment_type
  ON pending_orders (payment_type);

-- ── Verification ─────────────────────────────────────────────────────────────
SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_name = 'orders'
  AND column_name IN ('cod_advance', 'remaining_to_collect', 'cod_tax', 'food_amount')
ORDER BY column_name;

SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_name = 'pending_orders'
  AND column_name IN ('payment_type', 'food_amount', 'cod_tax')
ORDER BY column_name;

-- ============================================================================
-- EXPECTED OUTPUT (orders):
--   cod_advance          | numeric | 0
--   cod_tax              | numeric | 0        (existing)
--   food_amount          | numeric | 0        (existing)
--   remaining_to_collect | numeric | 0
--
-- EXPECTED OUTPUT (pending_orders):
--   cod_tax              | numeric | 0        (existing)
--   food_amount          | numeric | 0        (existing)
--   payment_type         | text    | null
-- ============================================================================
