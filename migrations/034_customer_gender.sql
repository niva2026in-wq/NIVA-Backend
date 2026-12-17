-- ============================================================
-- Migration 034 — Add gender column to customers
-- Idempotent, additive, non-breaking.
-- Existing rows will have gender = NULL; they will be prompted
-- to fill it in through the profile-completion onboarding flow.
-- ============================================================

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS gender TEXT
  CHECK (
    gender IS NULL
    OR gender IN ('male', 'female', 'other', 'prefer_not_to_say')
  );

-- Index for analytics / filtering (low cardinality but cheap to add)
CREATE INDEX IF NOT EXISTS idx_customers_gender ON customers (gender)
  WHERE gender IS NOT NULL;

-- ============================================================
-- Verification
-- ============================================================
SELECT
  COUNT(*)                                     AS total_customers,
  COUNT(*) FILTER (WHERE gender IS NOT NULL)   AS with_gender,
  COUNT(*) FILTER (WHERE gender IS NULL)       AS without_gender
FROM customers;
