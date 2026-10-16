-- ============================================================================
-- MIGRATION 017: Coupon System — Free Room Delivery + Eligibility + Redemptions
-- ============================================================================
-- PURPOSE:
--   Extend the existing `coupons` table to support the new Admin coupon
--   management features without breaking any existing coupon behaviour:
--     • Free Room Delivery benefit (zeroes the eligible room-delivery fee)
--     • Restaurant eligibility (all | selected restaurants)
--     • Cuisine/category eligibility (all | selected categories)
--     • Minimum / optional maximum qualifying FOOD order value
--     • Single-use-per-customer + per-customer limit + global usage limit
--     • Validity window start_date / end_date (end_date already existed)
--     • Human-readable name + description
--
--   Also creates a `coupon_redemptions` ledger so the applied coupon benefit
--   is preserved historically even if the admin later edits/disables the coupon,
--   and so per-customer / global usage limits can be enforced atomically.
--
--   Finally adds coupon-benefit columns to `orders` so Admin Order Details can
--   show exactly what was applied at order-creation time.
--
-- SAFETY:
--   • 100% additive. No column is dropped or renamed. No data is modified.
--   • Every statement uses IF NOT EXISTS — idempotent, safe to re-run.
--   • New columns have defaults that make existing coupons behave EXACTLY as
--     before (restaurant_scope='all', cuisine_scope='all',
--     free_room_delivery=false, min_order_value=0, times_used=0).
--
-- RUN IN: Supabase SQL Editor (https://app.supabase.com -> SQL Editor)
-- NOTE:   This migration file has been WRITTEN but must be APPLIED manually in
--         Supabase by an operator with DB access. It was not auto-applied.
-- ============================================================================

-- ── coupons table: metadata ────────────────────────────────────────────────
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS coupon_name       TEXT;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS description       TEXT;

-- ── coupons table: validity window ─────────────────────────────────────────
-- end_date already exists (combo_coupon_migration.sql). start_date was
-- referenced by application code but never created — add it safely.
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS start_date        TIMESTAMPTZ;

-- ── coupons table: Free Room Delivery benefit ──────────────────────────────
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS free_room_delivery BOOLEAN NOT NULL DEFAULT FALSE;

-- ── coupons table: Waive GST benefit ───────────────────────────────────────
-- When TRUE:
--   • Prepaid orders: the 2% GST is removed from the payable total.
--   • COD orders: the online COD advance becomes a FLAT ₹9 per order, regardless
--     of the food order value (overrides the normal >₹500 → 3% rule).
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS waive_gst BOOLEAN NOT NULL DEFAULT FALSE;

-- ── coupons table: restaurant eligibility ──────────────────────────────────
-- restaurant_scope: 'all' (default) | 'selected'
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS restaurant_scope  TEXT NOT NULL DEFAULT 'all';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS applicable_restaurant_ids UUID[] DEFAULT '{}';

-- ── coupons table: cuisine/category eligibility ────────────────────────────
-- cuisine_scope: 'all' (default) | 'selected'
-- applicable_cuisines holds menu_items.category string values (e.g. 'Biryani').
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS cuisine_scope     TEXT NOT NULL DEFAULT 'all';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS applicable_cuisines TEXT[] DEFAULT '{}';

-- ── coupons table: order value gates (FOOD subtotal only) ──────────────────
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS min_order_value   DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_order_value   DECIMAL(10,2);

-- ── coupons table: usage limits ────────────────────────────────────────────
-- single_use_per_customer: a customer account may redeem the coupon only once.
-- per_customer_limit:      optional explicit per-customer cap (ignored if NULL).
-- max_uses:                optional GLOBAL cap across all customers (NULL = unlimited).
-- times_used:              running global redemption counter.
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS single_use_per_customer BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS per_customer_limit INTEGER;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_uses          INTEGER;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS times_used        INTEGER NOT NULL DEFAULT 0;

-- Relax discount_value CHECK so a pure free-room-delivery coupon can have 0.
ALTER TABLE coupons DROP CONSTRAINT IF EXISTS coupons_discount_value_check;
-- (combo_coupon_migration.sql already relaxed this to >= 0; keep that semantics)
ALTER TABLE coupons ADD CONSTRAINT coupons_discount_value_check CHECK (discount_value >= 0);

-- ── orders table: coupon benefit snapshot (for Admin Order Details) ─────────
-- coupon_code / coupon_discount already exist. Add the room-delivery benefit
-- snapshot so historical orders show exactly what was applied.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_free_room_delivery BOOLEAN DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_room_discount DECIMAL(10,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS original_room_delivery_charge DECIMAL(10,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_waive_gst BOOLEAN DEFAULT FALSE;

-- Mirror the same snapshot onto pending_orders so the shared order creator
-- (lib/paymentService.js) can carry the benefit through to the final order.
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS coupon_free_room_delivery BOOLEAN DEFAULT FALSE;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS coupon_room_discount DECIMAL(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS original_room_delivery_charge DECIMAL(10,2);
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS coupon_waive_gst BOOLEAN DEFAULT FALSE;

-- ── coupon_redemptions ledger ──────────────────────────────────────────────
-- One row per successful coupon application to an order. Immutable snapshot of
-- the benefit so it survives later edits/deletes of the coupon definition.
CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id            UUID REFERENCES coupons(id) ON DELETE SET NULL,
  coupon_code          TEXT NOT NULL,
  customer_id          UUID,
  order_id             UUID REFERENCES orders(id) ON DELETE CASCADE,
  razorpay_order_id    TEXT,
  benefit_type         TEXT,                 -- 'free_room_delivery' | 'discount' | 'free_room_delivery+discount'
  food_discount        DECIMAL(10,2) DEFAULT 0,
  room_delivery_discount DECIMAL(10,2) DEFAULT 0,
  original_room_delivery_charge DECIMAL(10,2) DEFAULT 0,
  free_room_delivery   BOOLEAN DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Prevent duplicate redemption rows for the same order+coupon (idempotent
-- against webhook/verify retries and double callbacks).
CREATE UNIQUE INDEX IF NOT EXISTS idx_coupon_redemptions_order_coupon
  ON coupon_redemptions (order_id, coupon_id);

-- Fast per-customer usage counting for single-use / per-customer-limit checks.
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_customer
  ON coupon_redemptions (coupon_id, customer_id);

CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon
  ON coupon_redemptions (coupon_id);

-- ── Atomic global usage increment RPC ──────────────────────────────────────
-- Used by the order creator to bump coupons.times_used safely under concurrency.
CREATE OR REPLACE FUNCTION increment_coupon_usage(p_coupon_id UUID)
RETURNS INTEGER
LANGUAGE sql
AS $$
  UPDATE coupons
     SET times_used = COALESCE(times_used, 0) + 1,
         updated_at = now()
   WHERE id = p_coupon_id
  RETURNING times_used;
$$;

-- ── Verification ───────────────────────────────────────────────────────────
SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_name = 'coupons'
  AND column_name IN (
    'free_room_delivery','restaurant_scope','applicable_restaurant_ids',
    'cuisine_scope','applicable_cuisines','min_order_value','max_order_value',
    'single_use_per_customer','per_customer_limit','max_uses','times_used',
    'start_date','coupon_name','description'
  )
ORDER BY column_name;
