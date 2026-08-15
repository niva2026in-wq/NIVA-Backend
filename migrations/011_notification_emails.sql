-- ============================================================================
-- MIGRATION 011: Partner Email, Restaurant Owner Email & Email Logging
-- ============================================================================
-- PURPOSE:
--   1. Add `email` column to `partners` table
--   2. Add `owner_email` column to `restaurants` table
--   3. Create `email_notifications_log` table for idempotent email delivery tracking
--
-- SAFETY:
--   - All schema changes are additive (ADD COLUMN IF NOT EXISTS, CREATE TABLE IF NOT EXISTS)
--   - Idempotent: safe to re-run.
--   - No existing data is modified.
--
-- RUN IN: Supabase SQL Editor (paste and execute once)
-- ============================================================================

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 1 · Add email column to partners table
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE partners ADD COLUMN IF NOT EXISTS email TEXT;

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 2 · Add owner_email column to restaurants table
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS owner_email TEXT;

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 3 · email_notifications_log table (idempotency + audit)
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS email_notifications_log (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      UUID NOT NULL,
  event_type    TEXT NOT NULL,
  recipient     TEXT NOT NULL,
  recipient_type TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'failed', 'skipped')),
  error_message TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Unique constraint for idempotency: one email per order+event+recipient
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_log_idempotent
  ON email_notifications_log (order_id, event_type, recipient);

-- Index for querying by order
CREATE INDEX IF NOT EXISTS idx_email_log_order
  ON email_notifications_log (order_id);

-- Index for admin debugging
CREATE INDEX IF NOT EXISTS idx_email_log_status
  ON email_notifications_log (status, created_at DESC);

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 4 · RLS for email_notifications_log
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE email_notifications_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_full_access_email_log" ON email_notifications_log;
CREATE POLICY "service_role_full_access_email_log"
  ON email_notifications_log FOR ALL
  USING (true)
  WITH CHECK (true);

-- ────────────────────────────────────────────────────────────────────────────
-- VERIFICATION
-- ────────────────────────────────────────────────────────────────────────────
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_name = 'partners' AND column_name = 'email';

SELECT column_name, data_type
FROM information_schema.columns
WHERE table_name = 'restaurants' AND column_name = 'owner_email';

SELECT table_name FROM information_schema.tables
WHERE table_schema = 'public' AND table_name = 'email_notifications_log';

COMMIT;
