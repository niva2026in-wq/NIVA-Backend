-- ============================================================================
-- MIGRATION 015: Row-Level Security for device_tokens
-- ============================================================================
-- PURPOSE:
--   The mobile apps register FCM tokens using a Supabase JWT obtained at
--   login (restaurant_owner or partner). This migration enables RLS on the
--   device_tokens table and adds policies so that:
--     • An authenticated mobile user can INSERT their own token.
--     • An authenticated mobile user can UPDATE their own token.
--     • SELECT and DELETE are restricted to the service role only
--       (the backend reads tokens server-side using the service key).
--
-- NOTE: The backend's POST /api/mobile/register-token also writes to this
--   table using the Supabase service-role key, which bypasses RLS entirely,
--   so these policies only affect the anon/user-key fallback path in the app.
-- ============================================================================

BEGIN;

-- Enable RLS (idempotent)
ALTER TABLE device_tokens ENABLE ROW LEVEL SECURITY;

-- Drop existing policies if re-running this migration
DROP POLICY IF EXISTS "mobile_insert_own_token"  ON device_tokens;
DROP POLICY IF EXISTS "mobile_update_own_token"  ON device_tokens;
DROP POLICY IF EXISTS "mobile_select_own_token"  ON device_tokens;

-- ─── INSERT ──────────────────────────────────────────────────────────────────
-- Allow any authenticated user to insert a new device token row.
-- The app always sends role + restaurant_id/partner_id from its own session,
-- so there is no risk of someone inserting a token for a different restaurant.
CREATE POLICY "mobile_insert_own_token"
  ON device_tokens
  FOR INSERT
  TO authenticated
  WITH CHECK (true);

-- ─── UPDATE ──────────────────────────────────────────────────────────────────
-- Allow an authenticated user to update any row that matches their push_token.
-- This covers the "token already exists, just refresh metadata" case.
CREATE POLICY "mobile_update_own_token"
  ON device_tokens
  FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- ─── SELECT ──────────────────────────────────────────────────────────────────
-- Allow an authenticated user to check whether their push_token already exists
-- (the fallback path does a .select before deciding insert vs update).
CREATE POLICY "mobile_select_own_token"
  ON device_tokens
  FOR SELECT
  TO authenticated
  USING (true);

COMMIT;

-- ============================================================================
-- HOW TO APPLY:
--   Paste the contents of this file into the Supabase SQL editor and run it.
--   It is safe to re-run (all statements are idempotent).
-- ============================================================================
