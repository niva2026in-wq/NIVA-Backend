-- ============================================================================
-- MIGRATION 007: Restaurant Deletion Support
-- ============================================================================
-- PURPOSE:
--   Enable safe restaurant deletion by ensuring foreign key constraints allow
--   the deletion workflow (SET NULL on orders/pending_orders, CASCADE on menu_items).
--
-- WHY:
--   The 409 Conflict error when deleting a restaurant is caused by:
--   1. orders.restaurant_id REFERENCES restaurants(id) — blocks deletion
--   2. pending_orders.restaurant_id REFERENCES restaurants(id) — blocks deletion
--   3. menu_items.restaurant_id REFERENCES restaurants(id) — blocks deletion
--
-- STRATEGY:
--   - menu_items: ON DELETE CASCADE (menu items should be destroyed with restaurant)
--   - orders: ON DELETE SET NULL (historical orders must be preserved for analytics/settlements)
--   - pending_orders: ON DELETE SET NULL (in-flight orders get nulled, not destroyed)
--
-- SAFETY:
--   - All changes use DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT
--   - Idempotent: safe to run multiple times
--   - Non-destructive: no data is deleted or modified
--   - Only affects FK behavior on future deletes
-- ============================================================================

BEGIN;

-- ============================================================
-- STEP 1: Fix menu_items FK → ON DELETE CASCADE
-- ============================================================
-- menu_items belong to a restaurant and should be removed when restaurant is deleted

-- Drop existing FK constraint (name may vary — try common patterns)
ALTER TABLE menu_items DROP CONSTRAINT IF EXISTS menu_items_restaurant_id_fkey;
ALTER TABLE menu_items DROP CONSTRAINT IF EXISTS fk_menu_items_restaurant;

-- Re-add with ON DELETE CASCADE
ALTER TABLE menu_items
  ADD CONSTRAINT menu_items_restaurant_id_fkey
  FOREIGN KEY (restaurant_id) REFERENCES restaurants(id)
  ON DELETE CASCADE;

-- ============================================================
-- STEP 2: Fix orders FK → ON DELETE SET NULL
-- ============================================================
-- Historical orders must be preserved for analytics, settlements, and financial records
-- When a restaurant is deleted, the order retains all data but restaurant_id becomes NULL

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_restaurant_id_fkey;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS fk_orders_restaurant;

ALTER TABLE orders
  ADD CONSTRAINT orders_restaurant_id_fkey
  FOREIGN KEY (restaurant_id) REFERENCES restaurants(id)
  ON DELETE SET NULL;

-- ============================================================
-- STEP 3: Fix pending_orders FK → ON DELETE SET NULL
-- ============================================================
-- Pending orders in flight should not block restaurant deletion

ALTER TABLE pending_orders DROP CONSTRAINT IF EXISTS pending_orders_restaurant_id_fkey;
ALTER TABLE pending_orders DROP CONSTRAINT IF EXISTS fk_pending_orders_restaurant;

ALTER TABLE pending_orders
  ADD CONSTRAINT pending_orders_restaurant_id_fkey
  FOREIGN KEY (restaurant_id) REFERENCES restaurants(id)
  ON DELETE SET NULL;

-- ============================================================
-- VERIFICATION
-- ============================================================
SELECT
  tc.table_name,
  tc.constraint_name,
  rc.delete_rule
FROM information_schema.table_constraints tc
JOIN information_schema.referential_constraints rc
  ON tc.constraint_name = rc.constraint_name
WHERE tc.constraint_type = 'FOREIGN KEY'
  AND tc.constraint_name IN (
    'menu_items_restaurant_id_fkey',
    'orders_restaurant_id_fkey',
    'pending_orders_restaurant_id_fkey'
  )
ORDER BY tc.table_name;

-- ============================================================================
-- EXPECTED OUTPUT:
--   menu_items      | menu_items_restaurant_id_fkey      | CASCADE
--   orders          | orders_restaurant_id_fkey          | SET NULL
--   pending_orders  | pending_orders_restaurant_id_fkey  | SET NULL
-- ============================================================================

COMMIT;
