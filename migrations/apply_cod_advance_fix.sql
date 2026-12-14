-- ============================================================================
-- APPLY THIS IN SUPABASE SQL EDITOR FIRST if COD advance toggle is not working
-- ============================================================================
-- This applies the missing columns from Migration 035 (campus delivery fees)
-- and optionally disables COD advance for specific colleges.
--
-- After running this, restart your backend server and the COD advance toggle
-- in the Admin Price Controller will work correctly.
-- ============================================================================

BEGIN;

-- ── Add missing columns to charge_config (idempotent — safe to re-run) ──────

ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS cod_advance_enabled          BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS normal_delivery_fee          NUMERIC(10,2) NOT NULL DEFAULT 0
    CHECK (normal_delivery_fee >= 0);

ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS room_delivery_fee_standard   NUMERIC(10,2) NOT NULL DEFAULT 19
    CHECK (room_delivery_fee_standard >= 0),
  ADD COLUMN IF NOT EXISTS room_delivery_fee_premium    NUMERIC(10,2) NOT NULL DEFAULT 29
    CHECK (room_delivery_fee_premium >= 0);

ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS platform_fee_ref             NUMERIC(10,2) NOT NULL DEFAULT 9
    CHECK (platform_fee_ref >= 0),
  ADD COLUMN IF NOT EXISTS cod_advance_ref              NUMERIC(10,2) NOT NULL DEFAULT 9
    CHECK (cod_advance_ref >= 0),
  ADD COLUMN IF NOT EXISTS normal_delivery_fee_ref      NUMERIC(10,2) NOT NULL DEFAULT 0
    CHECK (normal_delivery_fee_ref >= 0),
  ADD COLUMN IF NOT EXISTS room_delivery_fee_ref        NUMERIC(10,2) NOT NULL DEFAULT 29
    CHECK (room_delivery_fee_ref >= 0);

-- ── Seed Amrita and VIT if not already present ───────────────────────────────

INSERT INTO colleges (id, name, code)
VALUES
  ('00000000-0000-0000-0000-0000000000a2', 'Amrita University AP', 'AMRITA'),
  ('00000000-0000-0000-0000-0000000000a3', 'VIT University AP',    'VITAP')
ON CONFLICT DO NOTHING;

-- ── Seed charge_config rows for new colleges ─────────────────────────────────

INSERT INTO charge_config (college_id)
VALUES
  ('00000000-0000-0000-0000-0000000000a2'),
  ('00000000-0000-0000-0000-0000000000a3')
ON CONFLICT (college_id) DO NOTHING;

-- ── OPTIONAL: Disable COD advance for specific colleges ─────────────────────
-- Uncomment and edit the college_id to disable COD advance immediately.
-- You can also do this from the Admin Price Controller UI after running this.
--
-- Disable for SRM:
-- UPDATE charge_config SET cod_advance_enabled = false
--  WHERE college_id = '00000000-0000-0000-0000-0000000000a1';
--
-- Disable for Amrita:
-- UPDATE charge_config SET cod_advance_enabled = false
--  WHERE college_id = '00000000-0000-0000-0000-0000000000a2';
--
-- Disable for ALL colleges at once (nuclear option):
-- UPDATE charge_config SET cod_advance_enabled = false;

-- ── Verify the result ────────────────────────────────────────────────────────

SELECT
  c.name AS college,
  cc.cod_advance_enabled,
  cc.platform_fee,
  cc.normal_delivery_fee,
  cc.room_delivery_fee_standard,
  cc.handling_enabled,
  cc.handling_amount,
  cc.gst_enabled
FROM charge_config cc
JOIN colleges c ON c.id = cc.college_id
ORDER BY c.name;

COMMIT;
