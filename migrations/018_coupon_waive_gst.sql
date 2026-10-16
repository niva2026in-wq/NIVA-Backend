-- ============================================================================
-- MIGRATION 018: Coupon "Waive GST" benefit columns
-- ============================================================================
-- CONTEXT:
--   Migration 017 was applied earlier, BEFORE the Waive GST benefit was added.
--   This migration adds ONLY the three missing columns so the feature works.
--   Without these, the admin "Waive GST" toggle cannot be saved (it silently
--   resets) and the benefit snapshot is not stored on orders.
--
-- EFFECT WHEN A COUPON HAS waive_gst = TRUE:
--   • Prepaid orders → the 2% GST is removed from the payable total.
--   • COD orders     → the online COD advance becomes a FLAT ₹9 per order,
--                      regardless of food value (even a ₹1000 order pays ₹9).
--
-- SAFETY: 100% additive, idempotent (IF NOT EXISTS). Safe to re-run.
-- RUN IN: Supabase SQL Editor.
-- ============================================================================

ALTER TABLE coupons        ADD COLUMN IF NOT EXISTS waive_gst         BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders         ADD COLUMN IF NOT EXISTS coupon_waive_gst  BOOLEAN DEFAULT FALSE;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS coupon_waive_gst  BOOLEAN DEFAULT FALSE;

-- Verification
SELECT table_name, column_name
FROM information_schema.columns
WHERE (table_name = 'coupons'        AND column_name = 'waive_gst')
   OR (table_name = 'orders'         AND column_name = 'coupon_waive_gst')
   OR (table_name = 'pending_orders' AND column_name = 'coupon_waive_gst')
ORDER BY table_name;
