-- ============================================================================
-- Migration 035 — Campus-wise Delivery Fees + Amrita & VIT Colleges
-- ============================================================================
-- Additive and idempotent (safe to re-run):
--   1. Seed Amrita University AP and VIT University AP as campuses.
--   2. Add per-college delivery fee fields to charge_config so the admin can
--      configure Normal / Room (standard + premium tier) delivery fees for
--      each campus independently via the Price Controller.
--   3. Add cod_advance_enabled — a per-college toggle.  When false the COD
--      advance is ₹0 for that campus and the customer sees FREE.
--   4. Add *_ref columns — the "list" / reference amounts for the FREE
--      strikethrough display on the customer checkout.  Defaults match the
--      current hard-coded values in pricing.js so nothing changes visually
--      until an admin explicitly edits them.
--   5. Seed charge_config rows for the two new colleges (using the same
--      current-default values so a new campus costs ₹0 to bring online).
--
-- NOTHING here touches an existing calculation.  All new columns have sane
-- defaults so old orders and existing routes continue to work unchanged.
-- ============================================================================

BEGIN;

-- ── 1. Seed the two additional campuses ─────────────────────────────────────
-- ON CONFLICT DO NOTHING covers both the primary-key (id) and the unique (name)
-- constraints, so the insert is safe regardless of which key already exists.
INSERT INTO colleges (id, name, code)
VALUES
  ('00000000-0000-0000-0000-0000000000a2', 'Amrita University AP', 'AMRITA'),
  ('00000000-0000-0000-0000-0000000000a3', 'VIT University AP',    'VITAP')
ON CONFLICT DO NOTHING;

-- ── 2. Normal delivery fee (currently free / ₹0) ───────────────────────────
ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS normal_delivery_fee          NUMERIC(10,2) NOT NULL DEFAULT 0
    CHECK (normal_delivery_fee >= 0);

-- ── 3. Room delivery fee tiers (replaces hardcoded pricing.js constants) ────
-- standard  → ≤4 items  (was: ₹19)
-- premium   → >4 items  (was: ₹29)
ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS room_delivery_fee_standard   NUMERIC(10,2) NOT NULL DEFAULT 19
    CHECK (room_delivery_fee_standard >= 0),
  ADD COLUMN IF NOT EXISTS room_delivery_fee_premium    NUMERIC(10,2) NOT NULL DEFAULT 29
    CHECK (room_delivery_fee_premium >= 0);

-- ── 4. COD advance toggle ───────────────────────────────────────────────────
-- When false the advance is forced to ₹0 regardless of cod_flat_amount /
-- cod_percent.  Existing rows default to true → no behaviour change.
ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS cod_advance_enabled          BOOLEAN NOT NULL DEFAULT true;

-- ── 5. Reference / list amounts for the FREE strikethrough UI ───────────────
-- These are what the customer sees struck-through when the actual charge is ₹0.
-- They default to the current standard prices; the admin can adjust them
-- independently of the actual charge.
ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS platform_fee_ref             NUMERIC(10,2) NOT NULL DEFAULT 9
    CHECK (platform_fee_ref >= 0),
  ADD COLUMN IF NOT EXISTS cod_advance_ref              NUMERIC(10,2) NOT NULL DEFAULT 9
    CHECK (cod_advance_ref >= 0),
  ADD COLUMN IF NOT EXISTS normal_delivery_fee_ref      NUMERIC(10,2) NOT NULL DEFAULT 0
    CHECK (normal_delivery_fee_ref >= 0),
  ADD COLUMN IF NOT EXISTS room_delivery_fee_ref        NUMERIC(10,2) NOT NULL DEFAULT 29
    CHECK (room_delivery_fee_ref >= 0);

-- ── 6. Seed charge_config rows for the two new colleges ─────────────────────
-- Uses the column defaults so the new campuses start with the same standard
-- pricing as SRM.  An admin can then edit each one independently.
INSERT INTO charge_config (college_id)
VALUES
  ('00000000-0000-0000-0000-0000000000a2'),
  ('00000000-0000-0000-0000-0000000000a3')
ON CONFLICT (college_id) DO NOTHING;

-- ── 7. Backfill — make sure SRM's platform_fee_ref equals the current platform_fee
--    so the UI shows the right strikethrough value from day one.
UPDATE charge_config cc
   SET platform_fee_ref = cc.platform_fee
  FROM colleges c
 WHERE c.id = cc.college_id
   AND c.code = 'SRMAP'
   AND cc.platform_fee_ref = 9;   -- only touch rows that still have the default

-- ── Verification ─────────────────────────────────────────────────────────────
SELECT
  c.name            AS college,
  cc.normal_delivery_fee,
  cc.room_delivery_fee_standard,
  cc.room_delivery_fee_premium,
  cc.cod_advance_enabled,
  cc.platform_fee,
  cc.platform_fee_ref,
  cc.cod_flat_amount,
  cc.cod_advance_ref
FROM charge_config cc
JOIN colleges c ON c.id = cc.college_id
ORDER BY c.name;

COMMIT;
