-- ============================================================================
-- MIGRATION 042: Add customers_with_devices to notification_broadcasts
-- ============================================================================
-- Context:
--   Migration 038 created notification_broadcasts with customer_count,
--   device_count, success_count, failure_count.
--
--   The admin dashboard showed "61 customers / 1 device" with no explanation
--   of why so few devices were reached. The missing column is
--   customers_with_devices — the count of targeted customers that actually
--   have at least one active push token registered.
--
--   With this column, the admin sees:
--     Eligible customers : 61
--     Customers with devices : 1
--     Devices targeted : 1
--     Successful sends : 1
--     Failed sends : 0
--
-- SAFETY: Additive, idempotent (IF NOT EXISTS). No data is modified.
-- ============================================================================

BEGIN;

ALTER TABLE notification_broadcasts
  ADD COLUMN IF NOT EXISTS customers_with_devices INTEGER NOT NULL DEFAULT 0;

-- Back-fill existing rows so they read 0 (device_count is a reasonable proxy
-- but we cannot retroactively compute the exact per-customer device coverage,
-- so leave as 0 and let future broadcasts populate it correctly).

-- Index: not needed — this is a summary column, never filtered.

COMMIT;
