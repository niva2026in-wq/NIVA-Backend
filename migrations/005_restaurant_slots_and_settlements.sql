-- ============================================================================
-- MIGRATION 005: Restaurant Slot Management & Settlement Tracking
-- ============================================================================
-- PURPOSE:
--   1. Add slot toggle columns to restaurants for slot delivery management
--   2. Add settlement tracking columns to orders
--
-- SAFETY: All changes are additive (ADD COLUMN IF NOT EXISTS)
-- ============================================================================

BEGIN;

-- ============================================================
-- STEP 1: Add slot toggle columns to restaurants
-- ============================================================
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS slot_breakfast BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS slot_lunch BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS slot_evening BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS slot_dinner BOOLEAN NOT NULL DEFAULT true;

-- ============================================================
-- STEP 2: Add settlement tracking to orders
-- ============================================================
ALTER TABLE orders ADD COLUMN IF NOT EXISTS restaurant_settled BOOLEAN DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS partner_settled BOOLEAN DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS restaurant_settled_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS partner_settled_at TIMESTAMPTZ;

-- ============================================================
-- STEP 3: Indexes for settlement queries
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_settled
  ON orders(restaurant_id, restaurant_settled)
  WHERE restaurant_settled = false AND status = 'delivered';

CREATE INDEX IF NOT EXISTS idx_orders_partner_settled
  ON orders(assigned_partner_id, partner_settled)
  WHERE partner_settled = false AND status = 'delivered';

-- ============================================================
-- VERIFICATION
-- ============================================================
SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_name = 'restaurants'
  AND column_name IN ('slot_breakfast', 'slot_lunch', 'slot_evening', 'slot_dinner')
ORDER BY column_name;

COMMIT;
