-- ============================================================================
-- MIGRATION 009: Restaurant Rating & Delivery Time
-- ============================================================================
-- PURPOSE:
--   Add rating, rating_count, delivery_time_min, delivery_time_max columns
--   to the restaurants table. These are admin-configurable values displayed
--   on the customer-facing restaurant page.
--
-- SAFETY: Additive only (ADD COLUMN IF NOT EXISTS). No data modified.
-- ============================================================================

ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS rating NUMERIC(2,1);
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS rating_count INTEGER;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_time_min INTEGER;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_time_max INTEGER;

-- ============================================================================
-- VERIFICATION
-- ============================================================================
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_name = 'restaurants'
  AND column_name IN ('rating', 'rating_count', 'delivery_time_min', 'delivery_time_max');
