-- ============================================================================
-- Migration 032 — Per-college restaurant Open/Closed status
-- ============================================================================
-- Extends the existing restaurant_colleges allocation (migration 029) with an
-- owner-controlled Open/Closed flag per college. This is DISTINCT from the
-- admin-controlled allocation:
--
--   restaurant_colleges.is_active  = ADMIN allocation (owner cannot change it;
--                                    false = allocation disabled by admin).
--   restaurant_colleges.is_open    = OWNER open/close for that college
--                                    (true = accepting orders from that college).
--
-- A restaurant accepts orders from a college only when the allocation is active
-- (is_active = true) AND the owner has it open (is_open = true) AND the college
-- itself is active. Menu-item availability (migration 031) is a separate, third
-- level and is unaffected.
--
-- Additive, idempotent, preserves all data. Existing allocations default to
-- OPEN so current behaviour is unchanged.
-- ============================================================================

BEGIN;

ALTER TABLE restaurant_colleges
  ADD COLUMN IF NOT EXISTS is_open BOOLEAN NOT NULL DEFAULT true;

-- Fast lookup of open allocations per college (customer listing / checkout).
CREATE INDEX IF NOT EXISTS idx_restaurant_colleges_open
  ON restaurant_colleges (college_id, is_active, is_open);

SELECT 'restaurant_colleges' AS tbl,
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE is_open) AS open_count
  FROM restaurant_colleges;

COMMIT;
