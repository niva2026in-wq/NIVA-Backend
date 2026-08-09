-- Migration: Add recipient contact fields to saved_addresses
-- Safe to run multiple times (IF NOT EXISTS)
-- Does NOT modify or recreate the existing table or lose data.

ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS recipient_name TEXT;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS recipient_phone TEXT;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS address_type TEXT DEFAULT 'self';

-- Add check constraint only if it doesn't already exist
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'saved_addresses_address_type_check'
  ) THEN
    ALTER TABLE saved_addresses
      ADD CONSTRAINT saved_addresses_address_type_check
      CHECK (address_type IN ('self', 'other'));
  END IF;
END$$;
