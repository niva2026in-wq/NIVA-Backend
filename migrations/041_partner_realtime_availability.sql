-- ============================================================================
-- Migration 041 — Enable Supabase Realtime for partners table
-- ============================================================================
-- PURPOSE
--   Partners.is_online changes (partner goes online/offline) must be visible
--   to the customer checkout without a page reload. Adding the partners table
--   to the supabase_realtime publication lets customers subscribe to is_online
--   changes in real time.
--
-- BEFORE THIS MIGRATION:
--   - orders and slot_instances were in the realtime publication (migrations
--     014 and 026 respectively) but partners was NOT.
--   - The customer app had no way to react to is_online changes without an
--     explicit API call, leaving a window where Block/Room Delivery could appear
--     available after the last partner went offline.
--
-- AFTER THIS MIGRATION:
--   - Customers subscribed to partners(is_online) will see real-time updates
--     and the checkout UI can refresh Block/Room Delivery availability instantly.
--
-- SAFETY: additive, idempotent — ALTER PUBLICATION ... ADD TABLE is safe to
-- re-run if partners is already in the publication.
--
-- NOTE: REPLICA IDENTITY FULL is required so that UPDATE events include the
-- old row (before the change) in the realtime payload, letting clients diff
-- the previous and current is_online values.
-- ============================================================================

BEGIN;

-- Make sure the partners table sends full row data on updates/deletes.
-- Without FULL identity, Supabase Realtime UPDATE events only carry the new
-- row, not the previous one — which is fine for our purposes here.
ALTER TABLE partners REPLICA IDENTITY FULL;

-- Add partners to the realtime publication so is_online changes are broadcast.
-- Use DO block for idempotency — adding an already-present table is an error
-- in older Postgres versions.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND tablename = 'partners'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE partners;
  END IF;
END;
$$;

-- ── Verification ─────────────────────────────────────────────────────────────
SELECT tablename
FROM pg_publication_tables
WHERE pubname = 'supabase_realtime'
ORDER BY tablename;

COMMIT;
