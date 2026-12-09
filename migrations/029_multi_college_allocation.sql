-- ============================================================================
-- Migration 029 — Multi-College Restaurant Allocation (many-to-many)
-- ============================================================================
-- CONTEXT
--   Migration 023 introduced a SINGLE-college model: a `colleges` table (seeded
--   only "SRM University AP"), a single `restaurants.college_id` FK, and
--   `orders.college_id`. The checkout derives an order's college from that one
--   restaurant→college pointer (lib/pricingConfig.getCollegeIdForRestaurant).
--
--   The multi-college platform requires that ONE restaurant (one identity, one
--   shared menu) can serve MANY colleges. This migration adds that capability
--   ADDITIVELY and IDEMPOTENTLY — it is safe to re-run and preserves every row.
--
-- WHAT THIS DOES
--   1. Seeds the two new colleges (VIT AP, Amrita University). SRM already exists.
--   2. Creates `restaurant_colleges` — the many-to-many allocation table.
--   3. Backfills `restaurant_colleges` from the existing `restaurants.college_id`
--      so CURRENT visibility/behaviour is preserved exactly (every restaurant
--      stays allocated to the college it already had — SRM for all today).
--   4. Adds `customers.college_id` (structured) and backfills it from the
--      free-text `customers.college` by exact name match. The free-text column
--      is kept untouched for display/back-compat.
--   5. Indexes + RLS (public read of ACTIVE allocations for the anon client;
--      service-role full access, matching every other NIVA table).
--
-- WHAT THIS DOES NOT DO (by design)
--   • Does NOT drop or change `restaurants.college_id`. It is retained as the
--     restaurant's "home" college so lib/pricingConfig keeps resolving a
--     college for charge_config/blocks with zero behaviour change. The junction
--     becomes the source of truth for VISIBILITY + ALLOCATION.
--   • Does NOT modify historical orders. Every order keeps its stored
--     `college_id` / `customer_college`. No college is ever guessed for history.
--   • Does NOT change any pricing/settlement calculation.
--
-- Run in the Supabase SQL editor (service role). Wrapped in a transaction.
-- ============================================================================

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- 1 · Seed the initial colleges. SRM AP (fixed id 0000…00a1) came from 023.
--     New colleges get deterministic ids so seed/backfill/tests are repeatable.
--     Names remain ADMIN-CONFIGURABLE (editable via the Admin Panel) — these are
--     only the initial values, never hardcoded in application logic.
-- ────────────────────────────────────────────────────────────────────────────
INSERT INTO colleges (id, name, code) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'SRM University AP',  'SRMAP'),
  ('00000000-0000-0000-0000-0000000000a2', 'VIT AP',             'VITAP'),
  ('00000000-0000-0000-0000-0000000000a3', 'Amrita University',  'AMRITA')
ON CONFLICT (name) DO NOTHING;

-- ────────────────────────────────────────────────────────────────────────────
-- 2 · restaurant_colleges — the many-to-many allocation table.
--     One row = "this restaurant is allocated to this college".
--     `is_active = false` means the allocation was removed by an admin but is
--     retained for audit; only is_active = true counts as "allocated".
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS restaurant_colleges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  college_id    UUID NOT NULL REFERENCES colleges(id)    ON DELETE CASCADE,
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by    UUID,
  UNIQUE (restaurant_id, college_id)
);

CREATE INDEX IF NOT EXISTS idx_restaurant_colleges_college
  ON restaurant_colleges (college_id, is_active);
CREATE INDEX IF NOT EXISTS idx_restaurant_colleges_restaurant
  ON restaurant_colleges (restaurant_id, is_active);

-- ────────────────────────────────────────────────────────────────────────────
-- 3 · Backfill allocations from the existing single-college pointer so nothing
--     disappears from any customer's view after this migration. Every existing
--     restaurant keeps the college it already belonged to.
-- ────────────────────────────────────────────────────────────────────────────
INSERT INTO restaurant_colleges (restaurant_id, college_id, is_active)
SELECT r.id, r.college_id, true
  FROM restaurants r
 WHERE r.college_id IS NOT NULL
ON CONFLICT (restaurant_id, college_id) DO NOTHING;

-- ────────────────────────────────────────────────────────────────────────────
-- 4 · customers.college_id — structured college for college-based visibility.
--     Backfilled from the free-text customers.college by exact (case/space-
--     insensitive) name match. Unmatched customers stay NULL (the app prompts
--     them to pick a college). The free-text column is left untouched.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS college_id UUID REFERENCES colleges(id) ON DELETE SET NULL;

UPDATE customers c
   SET college_id = col.id
  FROM colleges col
 WHERE c.college_id IS NULL
   AND c.college IS NOT NULL
   AND lower(btrim(c.college)) = lower(btrim(col.name));

CREATE INDEX IF NOT EXISTS idx_customers_college_id ON customers (college_id);

-- Helpful index for college-scoped order queries (analytics/rankings/filtering).
CREATE INDEX IF NOT EXISTS idx_orders_college_id ON orders (college_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_college
  ON orders (restaurant_id, college_id);

-- ────────────────────────────────────────────────────────────────────────────
-- 5 · Row Level Security.
--     Backend uses the service-role key (bypasses RLS). These policies are
--     defence-in-depth for the anon/customer client, which reads the junction
--     directly to filter restaurants by the customer's college.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE restaurant_colleges ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "restaurant_colleges_public_read" ON restaurant_colleges;
CREATE POLICY "restaurant_colleges_public_read" ON restaurant_colleges
  FOR SELECT USING (is_active = true);

DROP POLICY IF EXISTS "service_role_all_restaurant_colleges" ON restaurant_colleges;
CREATE POLICY "service_role_all_restaurant_colleges" ON restaurant_colleges
  FOR ALL USING (true) WITH CHECK (true);

-- ────────────────────────────────────────────────────────────────────────────
-- Verification (read-only)
-- ────────────────────────────────────────────────────────────────────────────
SELECT 'colleges' AS tbl, COUNT(*) AS n FROM colleges
UNION ALL SELECT 'restaurant_colleges', COUNT(*) FROM restaurant_colleges
UNION ALL SELECT 'restaurants_with_home_college',
                 COUNT(*) FROM restaurants WHERE college_id IS NOT NULL
UNION ALL SELECT 'customers_with_college_id',
                 COUNT(*) FROM customers WHERE college_id IS NOT NULL;

COMMIT;
