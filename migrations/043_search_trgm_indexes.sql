-- 043_search_trgm_indexes.sql
--
-- Speeds up the customer search endpoint (GET /api/restaurant-portal/restaurants/search),
-- which matches with ILIKE '%term%' on restaurants(name, cuisine) and
-- menu_items(name, category, description). A leading-wildcard ILIKE cannot use a
-- btree index, so without these it falls back to sequential table scans on every
-- keystroke. pg_trgm GIN indexes make '%term%' matches index-assisted.
--
-- SAFE + ADDITIVE + IDEMPOTENT:
--   * Only CREATE EXTENSION IF NOT EXISTS / CREATE INDEX IF NOT EXISTS.
--   * No schema, column, data, RLS or policy changes.
--   * No change to query results — search behaviour (college allocation,
--     open/closed, availability, pricing) is unchanged; only faster.
--   * Re-runnable: running it again is a no-op.
--
-- NOTE: CREATE INDEX (without CONCURRENTLY) takes a brief write lock on each
-- table. These tables are small (campus catalog), so it is near-instant. If you
-- prefer zero lock on a large table, run the CREATE INDEX statements manually
-- with CONCURRENTLY outside a transaction.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Restaurant name / cuisine search
CREATE INDEX IF NOT EXISTS idx_restaurants_name_trgm
  ON restaurants USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_restaurants_cuisine_trgm
  ON restaurants USING gin (cuisine gin_trgm_ops);

-- Menu item name / category / description search
CREATE INDEX IF NOT EXISTS idx_menu_items_name_trgm
  ON menu_items USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_menu_items_category_trgm
  ON menu_items USING gin (category gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_menu_items_description_trgm
  ON menu_items USING gin (description gin_trgm_ops);

-- Supporting btree indexes for the equality filters applied alongside search
-- (is_active / restaurant_available, and the restaurant_id IN (...) item filter).
CREATE INDEX IF NOT EXISTS idx_restaurants_active_available
  ON restaurants (is_active, restaurant_available);
CREATE INDEX IF NOT EXISTS idx_menu_items_restaurant_active
  ON menu_items (restaurant_id, is_active);
