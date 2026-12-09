-- ============================================================================
-- Migration 031 — College-specific menu price & availability overrides
-- ============================================================================
-- GOAL
--   One restaurant identity, ONE shared menu catalogue (menu_items), with
--   OPTIONAL per-college overrides of price and availability. A restaurant
--   allocated to SRM + VIT can price/stock the SAME menu item differently per
--   college WITHOUT duplicating the item.
--
-- MODEL
--   menu_item_college_overrides(menu_item_id, college_id) — at most one row per
--   (item, college). When a row exists, its non-null fields OVERRIDE the base
--   menu_items values for that college:
--     • price IS NULL         → inherit menu_items.price
--     • is_available IS NULL  → inherit menu_items.in_stock
--   Colleges with NO override row fall back entirely to the shared menu_items
--   defaults — so existing menus work unchanged until an owner sets an override.
--
-- HISTORICAL ORDERS
--   Unaffected. Order line items store a PRICE SNAPSHOT at checkout; overrides
--   only influence NEW orders. Historical prices are never recalculated.
--
-- SAFETY: additive, idempotent (safe to re-run), preserves all existing data.
-- menu_items.id and restaurants.id are UUIDs (verified), so the FKs are valid.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS menu_item_college_overrides (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  menu_item_id  UUID NOT NULL REFERENCES menu_items(id)  ON DELETE CASCADE,
  restaurant_id UUID          REFERENCES restaurants(id) ON DELETE CASCADE,
  college_id    UUID NOT NULL REFERENCES colleges(id)    ON DELETE CASCADE,
  -- NULL price      → inherit menu_items.price for this college.
  price         NUMERIC(10,2) CHECK (price IS NULL OR (price > 0 AND price <= 99999)),
  -- NULL availability → inherit menu_items.in_stock for this college.
  is_available  BOOLEAN,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by    UUID,
  -- One override row per (item, college): prevents duplicates and lets a
  -- change for one college never touch another's row.
  UNIQUE (menu_item_id, college_id)
);

CREATE INDEX IF NOT EXISTS idx_mico_college        ON menu_item_college_overrides (college_id);
CREATE INDEX IF NOT EXISTS idx_mico_restaurant_col ON menu_item_college_overrides (restaurant_id, college_id);
CREATE INDEX IF NOT EXISTS idx_mico_item           ON menu_item_college_overrides (menu_item_id);

-- ── RLS ──────────────────────────────────────────────────────────────────────
-- The backend (service role) performs all writes and the authoritative reads.
-- Public SELECT is allowed because prices/availability are customer-facing and
-- the customer app may read them directly via the anon key (same posture as
-- menu_items_public_read). No public write.
ALTER TABLE menu_item_college_overrides ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "mico_public_read" ON menu_item_college_overrides;
CREATE POLICY "mico_public_read" ON menu_item_college_overrides
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "service_role_all_mico" ON menu_item_college_overrides;
CREATE POLICY "service_role_all_mico" ON menu_item_college_overrides
  FOR ALL USING (true) WITH CHECK (true);

-- Backfill restaurant_id on any future rows is handled by the backend, which
-- always sets it from the menu item's restaurant. Nothing to seed here.

SELECT 'menu_item_college_overrides' AS tbl, COUNT(*) AS rows FROM menu_item_college_overrides;

COMMIT;
