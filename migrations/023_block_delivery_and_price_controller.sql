-- ============================================================================
-- Migration 023 — Block Delivery + Centralized Admin Price Controller
-- ============================================================================
-- Adds, additively and idempotently (safe to re-run):
--   1. colleges                 — campus entity (seed: SRM University AP)
--   2. restaurants.college_id   — associate restaurants with a college
--   3. delivery_blocks          — per-college block delivery pricing config
--   4. charge_config            — per-college tunable charges (platform %, GST,
--                                 handling, COD, platform fee) — DB-driven
--   5. menu_items.base_price    — preserved original price for reversible
--                                 bulk adjustments (effective price = `price`)
--   6. menu_price_adjustments   — audit/reset records for bulk menu adjustments
--   7. pricing_audit_log        — who changed what pricing field, when, why
--   8. orders / pending_orders  — block + charge snapshot columns
--
-- NOTHING here changes an existing calculation. New charge rows seed with the
-- SAME values that lib/pricing.js uses today, GST + handling default OFF (₹0),
-- and historical orders keep their stored breakdown + pricing_version. Run in
-- the Supabase SQL editor.
-- ============================================================================

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- 1 · colleges — campus entity. Architecture supports multiple campuses later.
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS colleges (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  code       TEXT,
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (name)
);

-- Seed the one existing campus. Fixed UUID so backend/seed code can reference
-- it deterministically and re-running never creates a duplicate.
INSERT INTO colleges (id, name, code)
VALUES ('00000000-0000-0000-0000-0000000000a1', 'SRM University AP', 'SRMAP')
ON CONFLICT (name) DO NOTHING;

-- ────────────────────────────────────────────────────────────────────────────
-- 2 · restaurants.college_id — associate each restaurant with a college.
--     Backfill every existing restaurant to the seeded SRM campus so current
--     behaviour (single campus) is preserved.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE restaurants
  ADD COLUMN IF NOT EXISTS college_id UUID REFERENCES colleges(id) ON DELETE SET NULL;

UPDATE restaurants
   SET college_id = '00000000-0000-0000-0000-0000000000a1'
 WHERE college_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_restaurants_college ON restaurants(college_id);

-- ────────────────────────────────────────────────────────────────────────────
-- 3 · delivery_blocks — per-college block delivery pricing (DB-driven).
--     fee_upto      = charge when total packets <= packet_threshold
--     fee_above     = charge when total packets >  packet_threshold
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS delivery_blocks (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  college_id       UUID NOT NULL REFERENCES colleges(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  fee_upto         NUMERIC(10,2) NOT NULL CHECK (fee_upto >= 0),
  fee_above        NUMERIC(10,2) NOT NULL CHECK (fee_above >= 0),
  packet_threshold INTEGER NOT NULL DEFAULT 4 CHECK (packet_threshold >= 1),
  is_active        BOOLEAN NOT NULL DEFAULT true,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (college_id, name)
);

CREATE INDEX IF NOT EXISTS idx_delivery_blocks_college_active
  ON delivery_blocks(college_id, is_active);

-- Seed the five initial blocks for SRM University AP (idempotent).
INSERT INTO delivery_blocks (college_id, name, fee_upto, fee_above, packet_threshold, sort_order) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'V-Block',   9,  19, 4, 1),
  ('00000000-0000-0000-0000-0000000000a1', 'SR-Block',  9,  19, 4, 2),
  ('00000000-0000-0000-0000-0000000000a1', 'X-Lab',     9,  19, 4, 3),
  ('00000000-0000-0000-0000-0000000000a1', 'CV Raman', 19,  29, 4, 4),
  ('00000000-0000-0000-0000-0000000000a1', 'NAB',      19,  29, 4, 5)
ON CONFLICT (college_id, name) DO NOTHING;

-- ────────────────────────────────────────────────────────────────────────────
-- 4 · charge_config — per-college tunable charges. One row per college.
--     Seeded with the EXACT values lib/pricing.js uses today, so until an admin
--     edits a row the computed totals are byte-for-byte identical to current.
--     GST + handling default DISABLED / ₹0 → no new line appears until enabled.
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS charge_config (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  college_id           UUID NOT NULL REFERENCES colleges(id) ON DELETE CASCADE,
  -- Prepaid platform percentage (the existing "3% charge").
  prepaid_percent      NUMERIC(6,4) NOT NULL DEFAULT 0.03 CHECK (prepaid_percent >= 0 AND prepaid_percent <= 1),
  -- Flat platform fee (the existing ₹9, prepaid only).
  platform_fee         NUMERIC(10,2) NOT NULL DEFAULT 9 CHECK (platform_fee >= 0),
  platform_fee_enabled BOOLEAN NOT NULL DEFAULT true,
  -- COD advance rule (NIVA Foods): flat below threshold, percent above.
  cod_percent          NUMERIC(6,4) NOT NULL DEFAULT 0.04 CHECK (cod_percent >= 0 AND cod_percent <= 1),
  cod_flat_amount      NUMERIC(10,2) NOT NULL DEFAULT 9 CHECK (cod_flat_amount >= 0),
  cod_flat_threshold   NUMERIC(10,2) NOT NULL DEFAULT 500 CHECK (cod_flat_threshold >= 0),
  -- GST — a DISTINCT, separately-displayed line. Default OFF so nothing changes.
  gst_enabled          BOOLEAN NOT NULL DEFAULT false,
  gst_percent          NUMERIC(6,4) NOT NULL DEFAULT 0 CHECK (gst_percent >= 0 AND gst_percent <= 1),
  gst_applies_to       TEXT NOT NULL DEFAULT 'food_subtotal'
                         CHECK (gst_applies_to IN ('food_subtotal', 'food_plus_charges')),
  -- Handling charge — net-new flat charge. Default OFF.
  handling_enabled     BOOLEAN NOT NULL DEFAULT false,
  handling_amount      NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (handling_amount >= 0),
  -- Bumped on every save; snapshotted onto each order for auditability.
  version              INTEGER NOT NULL DEFAULT 1,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by           UUID,
  UNIQUE (college_id)
);

INSERT INTO charge_config (college_id)
VALUES ('00000000-0000-0000-0000-0000000000a1')
ON CONFLICT (college_id) DO NOTHING;

-- ────────────────────────────────────────────────────────────────────────────
-- 5 · menu_items.base_price — preserved ORIGINAL price.
--     Effective (customer-facing) price stays in `menu_items.price`, so every
--     existing read path (catalog, checkout, menu) is UNCHANGED. A bulk
--     adjustment recomputes `price` FROM `base_price`, never from the current
--     price, so the same adjustment can never be applied twice.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS base_price NUMERIC(10,2);

-- Backfill base_price = price for existing rows (only where not yet set).
UPDATE menu_items SET base_price = price WHERE base_price IS NULL;

-- ────────────────────────────────────────────────────────────────────────────
-- 6 · menu_price_adjustments — one row per applied bulk adjustment. Lets the
--     admin see history and deactivate/reset. Deactivating restores base_price.
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS menu_price_adjustments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  college_id      UUID NOT NULL REFERENCES colleges(id) ON DELETE CASCADE,
  restaurant_id   UUID REFERENCES restaurants(id) ON DELETE CASCADE, -- NULL = all restaurants in college
  scope           TEXT NOT NULL CHECK (scope IN ('college', 'restaurant')),
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN
                    ('increase_fixed', 'decrease_fixed', 'increase_percent', 'decrease_percent')),
  amount          NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
  affected_count  INTEGER NOT NULL DEFAULT 0,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  reason          TEXT,
  created_by      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deactivated_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_menu_price_adj_college
  ON menu_price_adjustments(college_id, is_active);

-- ────────────────────────────────────────────────────────────────────────────
-- 7 · pricing_audit_log — immutable record of every successful pricing change.
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pricing_audit_log (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id       UUID,
  admin_email    TEXT,
  college_id     UUID REFERENCES colleges(id) ON DELETE SET NULL,
  restaurant_id  UUID REFERENCES restaurants(id) ON DELETE SET NULL,
  entity         TEXT NOT NULL,     -- 'block' | 'menu_bulk' | 'gst' | 'handling' | 'platform_fee' | 'charge_config'
  field          TEXT,
  previous_value TEXT,
  new_value      TEXT,
  operation      TEXT,              -- 'create' | 'update' | 'delete' | 'enable' | 'disable' | 'apply' | 'reset'
  reason         TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pricing_audit_created
  ON pricing_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pricing_audit_college
  ON pricing_audit_log(college_id, created_at DESC);

-- ────────────────────────────────────────────────────────────────────────────
-- 8 · orders / pending_orders — Block Delivery + charge snapshot columns.
--     Every one defaults to 0 / NULL so existing orders and the existing
--     Room/Normal flows are completely unaffected.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_block TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS block_delivery_charge NUMERIC(10,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_amount NUMERIC(10,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_percent NUMERIC(6,4) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS handling_charge NUMERIC(10,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS college_id UUID;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS charge_config_version INTEGER;

ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS delivery_block TEXT;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS block_delivery_charge NUMERIC(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS gst_amount NUMERIC(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS gst_percent NUMERIC(6,4) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS handling_charge NUMERIC(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS college_id UUID;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS charge_config_version INTEGER;

-- Fast lookup for unclaimed block-delivery orders (partner availability feed).
CREATE INDEX IF NOT EXISTS idx_orders_unassigned_block
  ON orders(status, delivery_type)
  WHERE delivery_type = 'block' AND assigned_partner_id IS NULL;

-- ────────────────────────────────────────────────────────────────────────────
-- 9 · Row Level Security
--     The backend uses the service-role key (bypasses RLS). These policies are
--     defence-in-depth for the anon/customer client:
--       • colleges / delivery_blocks / charge_config → public SELECT (the
--         customer checkout reads active blocks + charge config directly).
--       • menu_price_adjustments / pricing_audit_log → NO public policy, so the
--         anon key cannot read them; only the service-role backend can.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE colleges              ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_blocks       ENABLE ROW LEVEL SECURITY;
ALTER TABLE charge_config         ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_price_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_audit_log     ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "colleges_public_read" ON colleges;
CREATE POLICY "colleges_public_read" ON colleges
  FOR SELECT USING (is_active = true);

DROP POLICY IF EXISTS "delivery_blocks_public_read" ON delivery_blocks;
CREATE POLICY "delivery_blocks_public_read" ON delivery_blocks
  FOR SELECT USING (is_active = true);

DROP POLICY IF EXISTS "charge_config_public_read" ON charge_config;
CREATE POLICY "charge_config_public_read" ON charge_config
  FOR SELECT USING (true);

-- Service-role catch-all (matches the pattern used by every other NIVA table).
DROP POLICY IF EXISTS "service_role_all_colleges" ON colleges;
CREATE POLICY "service_role_all_colleges" ON colleges FOR ALL USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "service_role_all_delivery_blocks" ON delivery_blocks;
CREATE POLICY "service_role_all_delivery_blocks" ON delivery_blocks FOR ALL USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "service_role_all_charge_config" ON charge_config;
CREATE POLICY "service_role_all_charge_config" ON charge_config FOR ALL USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "service_role_all_menu_price_adjustments" ON menu_price_adjustments;
CREATE POLICY "service_role_all_menu_price_adjustments" ON menu_price_adjustments FOR ALL USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "service_role_all_pricing_audit_log" ON pricing_audit_log;
CREATE POLICY "service_role_all_pricing_audit_log" ON pricing_audit_log FOR ALL USING (true) WITH CHECK (true);

-- ────────────────────────────────────────────────────────────────────────────
-- Verification
-- ────────────────────────────────────────────────────────────────────────────
SELECT 'colleges' AS tbl, COUNT(*) FROM colleges
UNION ALL SELECT 'delivery_blocks', COUNT(*) FROM delivery_blocks
UNION ALL SELECT 'charge_config', COUNT(*) FROM charge_config;

COMMIT;
