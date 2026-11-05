-- ============================================================
-- Migration 019: RLS policies for partners, restaurants,
-- realtime access, and public data that the frontend needs.
-- Safe to run multiple times (uses DROP IF EXISTS).
-- ============================================================

-- ── RESTAURANTS (public read — customers browse the menu) ──────────────────
ALTER TABLE restaurants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "restaurants_public_read" ON restaurants;
CREATE POLICY "restaurants_public_read" ON restaurants
  FOR SELECT USING (true);

-- ── PARTNERS: own profile + partner role can read available orders ──────────
-- Partners see their own profile row via Supabase client
DROP POLICY IF EXISTS "partners_own_read" ON partners;
DROP POLICY IF EXISTS "partners_own" ON partners;
CREATE POLICY "partners_own_read" ON partners
  FOR SELECT
  USING (auth.uid() = id);

DROP POLICY IF EXISTS "partners_own_update" ON partners;
CREATE POLICY "partners_own_update" ON partners
  FOR UPDATE
  USING (auth.uid() = id);

-- ── ORDERS: partners can read available (unassigned) room-delivery orders ──
-- This is needed so realtime postgres_changes triggers fire for partners.
-- Partners can see: their assigned orders + unassigned available room orders.
DROP POLICY IF EXISTS "orders_partner_available" ON orders;
CREATE POLICY "orders_partner_available" ON orders
  FOR SELECT
  USING (
    -- Their assigned orders
    auth.uid() = assigned_partner_id
    OR
    -- Available unassigned room delivery orders (partners pick from these)
    (
      assigned_partner_id IS NULL
      AND delivery_type = 'room'
      AND status IN ('placed', 'accepted', 'preparing', 'ready_for_pickup', 'arrived_at_campus')
    )
  );

-- ── RESTAURANT PORTAL: restaurant owners read their own orders ─────────────
DROP POLICY IF EXISTS "orders_restaurant_read" ON orders;
CREATE POLICY "orders_restaurant_read" ON orders
  FOR SELECT
  USING (
    -- Their own assigned orders (existing customer/partner policies)
    auth.uid() = customer_id
    OR auth.uid() = assigned_partner_id
    -- Restaurant owner: match by restaurant_id via JWT email pattern
    OR restaurant_id IN (
      SELECT id FROM restaurants
      WHERE owner_phone = split_part(auth.jwt() ->> 'email', '@', 1)
    )
  );

-- ── MENU ITEMS: public read (already set, ensure it exists) ───────────────
DROP POLICY IF EXISTS "menu_public_read" ON menu_items;
CREATE POLICY "menu_public_read" ON menu_items
  FOR SELECT USING (true);

-- ── VENDORS TABLE (if it exists) ──────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'vendors') THEN
    EXECUTE 'ALTER TABLE vendors ENABLE ROW LEVEL SECURITY';
    EXECUTE 'DROP POLICY IF EXISTS "vendors_public_read" ON vendors';
    EXECUTE 'CREATE POLICY "vendors_public_read" ON vendors FOR SELECT USING (true)';
  END IF;
END $$;

-- ── DEVICE TOKENS: already handled by migration 015 ─────────────────────
-- device_tokens uses restaurant_id / partner_id (not user_id).
-- RLS policies for device_tokens were set in 015_device_tokens_rls.sql.
-- Nothing to do here.
