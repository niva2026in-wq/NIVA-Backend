-- Migration 000 — Base saved_addresses table
-- Run this ONLY if the saved_addresses table does not exist in your Supabase project.
-- Safe to skip if the table already exists (all ALTER statements in later migrations
-- use IF NOT EXISTS).
-- ============================================================================

CREATE TABLE IF NOT EXISTS saved_addresses (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      UUID        NOT NULL,
  label            TEXT,
  college          TEXT,
  hostel_type      TEXT        CHECK (hostel_type IN ('boys', 'girls')),
  hostel_name      TEXT        NOT NULL,
  room_number      TEXT        NOT NULL,
  landmark         TEXT,
  delivery_notes   TEXT,
  is_default       BOOLEAN     NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_saved_addresses_customer
  ON saved_addresses(customer_id);

-- Columns added by migration 006 (safe to run here too if starting fresh)
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS recipient_name TEXT;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS recipient_phone TEXT;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS address_type TEXT DEFAULT 'self'
  CHECK (address_type IN ('self', 'other'));

-- RLS: service-role backend bypasses all policies; anon key is blocked by default.
ALTER TABLE saved_addresses ENABLE ROW LEVEL SECURITY;

-- Allow a customer to read and manage their own addresses (anon/authenticated key)
DROP POLICY IF EXISTS "customers_own_addresses" ON saved_addresses;
CREATE POLICY "customers_own_addresses" ON saved_addresses
  FOR ALL
  USING (customer_id::text = auth.uid()::text)
  WITH CHECK (customer_id::text = auth.uid()::text);
