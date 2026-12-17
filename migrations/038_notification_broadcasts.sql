-- ============================================================================
-- MIGRATION 038: Admin Broadcast Notifications
-- ============================================================================
-- Creates the notification_broadcasts table for admin-initiated push campaigns,
-- and extends customer_notifications with a broadcast_id column so that:
--   • Each broadcast attempt is tracked with delivery statistics.
--   • Customers receive exactly one in-app notification per broadcast.
--   • A second admin submission with the same idempotency_key is
 a no-op.
--
-- Architecture:
--   notification_broadcasts  → one row per admin broadcast campaign
--   customer_notifications   → one row per customer per broadcast (broadcast_id FK)
--   customer_device_tokens   → existing; used to route push to Expo
--
-- SAFETY: Additive migration. Idempotent (IF NOT EXISTS / IF NOT EXISTS CONSTRAINT).
-- ============================================================================

BEGIN;

-- ── 1 · notification_broadcasts ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS notification_broadcasts (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Notification content
  title            TEXT        NOT NULL CHECK (char_length(title)   <= 150),
  body             TEXT        NOT NULL CHECK (char_length(body)    <= 1000),

  -- Target college (NULL = all active colleges)
  college_id       UUID        REFERENCES colleges(id) ON DELETE SET NULL,
  college_name     TEXT,       -- denormalized name snapshot at send time

  -- Delivery summary (updated after sending completes)
  status           TEXT        NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending', 'sent', 'partial', 'failed')),
  customer_count   INTEGER     NOT NULL DEFAULT 0,
  device_count     INTEGER     NOT NULL DEFAULT 0,
  success_count    INTEGER     NOT NULL DEFAULT 0,
  failure_count    INTEGER     NOT NULL DEFAULT 0,

  -- Idempotency: same key → return existing broadcast, skip resend
  idempotency_key  TEXT        UNIQUE,

  -- Audit
  sent_by          UUID,       -- Supabase auth UID of the admin
  sent_by_email    TEXT,       -- admin email snapshot

  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at          TIMESTAMPTZ
);

-- Fast listing: newest broadcasts first (admin history page)
CREATE INDEX IF NOT EXISTS idx_notification_broadcasts_list
  ON notification_broadcasts(created_at DESC);

-- College-scoped listing for admin
CREATE INDEX IF NOT EXISTS idx_notification_broadcasts_college
  ON notification_broadcasts(college_id, created_at DESC)
  WHERE college_id IS NOT NULL;

-- ── 2 · Extend customer_notifications with broadcast_id ──────────────────────

-- Add broadcast_id column (nullable — existing order-status notifications stay NULL)
ALTER TABLE customer_notifications
  ADD COLUMN IF NOT EXISTS broadcast_id UUID
  REFERENCES notification_broadcasts(id) ON DELETE SET NULL;

-- Deduplication for broadcasts: at most one notification row per customer per campaign.
-- Uses the same ON CONFLICT DO NOTHING pattern as order-status notifications.
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_notif_broadcast_dedup
  ON customer_notifications(customer_id, broadcast_id)
  WHERE broadcast_id IS NOT NULL;

-- ── 3 · RLS ───────────────────────────────────────────────────────────────────
-- notification_broadcasts: backend-only write, no direct client access
ALTER TABLE notification_broadcasts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "notification_broadcasts_service_role" ON notification_broadcasts;
CREATE POLICY "notification_broadcasts_service_role"
  ON notification_broadcasts FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- customer_notifications already has correct SELECT/UPDATE RLS for authenticated
-- customers (migration 036). The existing policies cover broadcast rows too because
-- customer_id = auth.uid() covers all notification types (order or broadcast).

COMMIT;
