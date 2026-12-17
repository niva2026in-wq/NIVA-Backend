-- ============================================================================
-- MIGRATION 036: Customer In-App Notifications
-- ============================================================================
-- Creates the customer_notifications table for the NIVA notification centre.
-- Backend (service-role key) writes notifications; customers read via RLS.
--
-- Deduplication: a UNIQUE index on (customer_id, order_id, type) prevents
-- duplicate notifications when the same status is committed more than once
-- (e.g. CAS retry paths). The INSERT uses ON CONFLICT DO NOTHING.
--
-- SAFETY: Additive migration. Idempotent (IF NOT EXISTS throughout).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS customer_notifications (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Supabase auth UID of the customer who owns this notification
  customer_id     UUID        NOT NULL,

  -- Order this notification relates to (nullable for non-order notifications)
  order_id        UUID        REFERENCES orders(id) ON DELETE SET NULL,
  order_number    TEXT,
  restaurant_name TEXT,

  -- Notification type key — matches STATUS_TO_TYPE in customerPushService.js
  -- Values: order_placed | order_accepted | order_preparing | order_prepared |
  --         order_arrived | order_out_for_delivery | order_delivered | order_cancelled
  type            TEXT        NOT NULL,

  -- Display content
  title           TEXT        NOT NULL,
  body            TEXT        NOT NULL,

  -- State
  is_read         BOOLEAN     NOT NULL DEFAULT FALSE,
  is_deleted      BOOLEAN     NOT NULL DEFAULT FALSE,  -- soft delete (customer can hide)

  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Row Level Security ────────────────────────────────────────────────────────

ALTER TABLE customer_notifications ENABLE ROW LEVEL SECURITY;

-- Authenticated customers can SELECT their own non-deleted notifications.
-- auth.uid() matches customer_id because NIVA customers authenticate via
-- Supabase Auth (the access_token sub IS their customer.id).
DROP POLICY IF EXISTS "customer_notifications_select" ON customer_notifications;
CREATE POLICY "customer_notifications_select"
  ON customer_notifications
  FOR SELECT
  TO authenticated
  USING (customer_id = auth.uid() AND is_deleted = FALSE);

-- Authenticated customers can UPDATE only their own notifications.
-- The backend enforces that only is_read / is_deleted are settable.
DROP POLICY IF EXISTS "customer_notifications_update" ON customer_notifications;
CREATE POLICY "customer_notifications_update"
  ON customer_notifications
  FOR UPDATE
  TO authenticated
  USING (customer_id = auth.uid());

-- ── Indexes ───────────────────────────────────────────────────────────────────

-- Deduplication: at most one notification per (customer, order, type) while active.
-- The INSERT in customerPushService uses ON CONFLICT DO NOTHING against this.
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_notifications_dedup
  ON customer_notifications(customer_id, order_id, type)
  WHERE order_id IS NOT NULL AND is_deleted = FALSE;

-- Fast pagination: list notifications for a customer newest-first
CREATE INDEX IF NOT EXISTS idx_customer_notifications_list
  ON customer_notifications(customer_id, created_at DESC)
  WHERE is_deleted = FALSE;

-- Fast unread count
CREATE INDEX IF NOT EXISTS idx_customer_notifications_unread
  ON customer_notifications(customer_id, is_read)
  WHERE is_deleted = FALSE AND is_read = FALSE;

COMMIT;
