-- ============================================================================
-- MIGRATION 008: Restaurant Badge URL
-- ============================================================================
-- PURPOSE:
--   Add a badge_url column to restaurants for storing a small logo/badge image.
--   This is separate from image_url (cover image used in restaurant cards).
--   The badge appears on all product cards belonging to the restaurant.
--
-- SAFETY: Additive only (ADD COLUMN IF NOT EXISTS). No data modified.
-- ============================================================================

ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS badge_url TEXT;

-- ============================================================================
-- VERIFICATION
-- ============================================================================
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_name = 'restaurants'
  AND column_name = 'badge_url';

-- EXPECTED: badge_url | text | YES
