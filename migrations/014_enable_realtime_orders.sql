-- ============================================================================
-- MIGRATION 014: Enable Supabase Realtime for the orders table
-- ============================================================================
-- PURPOSE:
--   The restaurant/partner mobile apps subscribe to INSERT/UPDATE events on
--   the `orders` table via Supabase Realtime to trigger the new-order siren
--   INSTANTLY (vs the 10-second safety poll fallback).
--
--   Supabase Realtime only broadcasts changes for tables that are explicitly
--   added to the `supabase_realtime` publication. Without this, the mobile
--   realtime subscription connects but never receives any events.
--
-- SAFETY:
--   - Idempotent: checks if the table is already in the publication first.
--   - No schema changes, no data changes.
--
-- NOTE ON RLS:
--   Realtime respects Row Level Security. The mobile apps use the anon key.
--   If the `orders` table has RLS enabled, the anon role must have a SELECT
--   policy that lets it see order rows, otherwise realtime will not deliver
--   the events. The apps also filter client-side by restaurant_id, so a
--   permissive SELECT policy for the anon role is acceptable here. If your
--   orders table has RLS enabled and realtime still doesn't fire, add a
--   SELECT policy (example at the bottom, commented out).
-- ============================================================================

DO $$
BEGIN
  -- Add `orders` to the realtime publication if not already present
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'orders'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.orders';
  END IF;
END $$;

-- Ensure UPDATE/DELETE payloads include the full old row (needed so the app
-- can read restaurant_id on updates). Default is 'default' (primary key only).
ALTER TABLE public.orders REPLICA IDENTITY FULL;

-- ============================================================================
-- OPTIONAL — only if `orders` has RLS enabled and realtime still doesn't fire:
--
--   ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
--   CREATE POLICY "anon can read orders for realtime"
--     ON public.orders FOR SELECT
--     TO anon
--     USING (true);
--
-- ============================================================================
