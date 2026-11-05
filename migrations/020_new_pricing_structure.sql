-- ============================================================================
-- MIGRATION 020: New Pricing Structure — Breakdown Columns
-- ============================================================================
-- PURPOSE:
--   Support the Nov 2026 pricing change:
--     • Prepaid orders: 3% charge (was 2%) + new flat ₹9 platform fee.
--     • COD orders:     4% charge (was 3%), NIVA Foods ₹500 flat-tier unchanged.
--     • NIVA Foods Room Delivery: hostel-based ₹19/₹29 (was quantity-tiered).
--     • NIVA Deliveries: flat ₹29 (was packet-count-tiered).
--
--   Adds explicit breakdown columns so the Admin Panel can show the prepaid
--   percent charge, platform fee, and COD percent charge as DISTINCT line
--   items, without overloading the meaning of the existing `cod_tax` /
--   `cod_advance` / `room_delivery_charge` columns (which remain authoritative
--   for the actual amount collected and are NOT redefined by this migration).
--
--   `pricing_version` tags every order with the pricing ruleset it was
--   actually charged under, so historical orders are NEVER recalculated and
--   revenue reports stay accurate across the rate change.
--
-- SAFETY:
--   • 100% additive. No column is dropped, renamed, or has its existing
--     meaning changed. No data is modified.
--   • Every statement uses IF NOT EXISTS — idempotent, safe to re-run.
--   • Existing rows get pricing_version = 'legacy_v1' (accurate: they WERE
--     charged under the old 2%/3% rules) and 0 for the new numeric columns —
--     this does NOT retroactively change what those orders actually charged;
--     their original total_amount / cod_tax / room_delivery_charge are
--     untouched.
--
-- RUN IN: Supabase SQL Editor (https://app.supabase.com -> SQL Editor)
-- ============================================================================

-- ── orders table ─────────────────────────────────────────────────────────────

-- The 3% prepaid percentage charge amount (0 for COD orders, 0 if a
-- "Waive GST" coupon zeroed it).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prepaid_percent_charge DECIMAL(10,2) DEFAULT 0;

-- The flat ₹9 platform fee (0 for COD orders, 0 if waived by coupon).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_fee DECIMAL(10,2) DEFAULT 0;

-- The 4% COD percentage charge amount — informational breakdown field.
-- NIVA Foods COD: equal to the percent-tier portion of cod_advance/cod_tax
--   when the order is above the ₹500 flat-fee threshold, 0 at/below it.
-- NIVA Deliveries COD: the new 4% charge on the ₹29 delivery base.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_percent_charge DECIMAL(10,2) DEFAULT 0;

-- Which pricing ruleset this order was actually charged under.
-- 'legacy_v1'                  — orders created before this migration (2%/3%, tiered delivery fees)
-- 'v2_2026_11_prepaid3_cod4'   — orders created after (3%/4% + ₹9 platform fee, hostel/flat delivery fees)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pricing_version TEXT DEFAULT 'legacy_v1';

-- ── pending_orders table ──────────────────────────────────────────────────────
-- Mirrors the same breakdown so the shared order creator (lib/paymentService.js)
-- can carry the exact charged amounts through from pending → final order.

ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS prepaid_percent_charge DECIMAL(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS platform_fee DECIMAL(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS cod_percent_charge DECIMAL(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS pricing_version TEXT DEFAULT 'legacy_v1';

-- ── Verification ─────────────────────────────────────────────────────────────
SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_name = 'orders'
  AND column_name IN ('prepaid_percent_charge', 'platform_fee', 'cod_percent_charge', 'pricing_version')
ORDER BY column_name;

SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_name = 'pending_orders'
  AND column_name IN ('prepaid_percent_charge', 'platform_fee', 'cod_percent_charge', 'pricing_version')
ORDER BY column_name;

-- ============================================================================
-- EXPECTED OUTPUT (orders and pending_orders, each):
--   cod_percent_charge      | numeric | 0
--   platform_fee            | numeric | 0
--   prepaid_percent_charge  | numeric | 0
--   pricing_version         | text    | 'legacy_v1'
-- ============================================================================
