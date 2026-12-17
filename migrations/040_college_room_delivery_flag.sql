-- ============================================================================
-- Migration 040 — Per-college Room Delivery enabled/disabled flag
-- ============================================================================
-- PURPOSE
--   Adds `room_delivery_enabled BOOLEAN NOT NULL DEFAULT true` to charge_config
--   so the admin can independently toggle Room Delivery ON or OFF for each
--   college without affecting Normal Delivery or Block Delivery.
--
-- DESIGN
--   • Stored in charge_config (one row per college) — the existing per-college
--     pricing table (migration 023 + 035). No new table required.
--   • DEFAULT true means existing SRM and all other college rows continue
--     working exactly as before — zero behaviour change until an admin changes.
--   • The backend create-order and foods-cod-initiate routes will reject orders
--     with delivery_type='room' when this flag is false for the order's college.
--   • The public /api/pricing/public-config endpoint already returns all
--     charge_config fields, so the customer app gets this automatically.
--
-- SAFETY: additive, idempotent (ADD COLUMN IF NOT EXISTS), preserves all data.
-- ============================================================================

BEGIN;

ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS room_delivery_enabled BOOLEAN NOT NULL DEFAULT true;

-- ── Verification ─────────────────────────────────────────────────────────────
SELECT
  c.name            AS college,
  cc.room_delivery_enabled
FROM charge_config cc
JOIN colleges c ON c.id = cc.college_id
ORDER BY c.name;

COMMIT;
