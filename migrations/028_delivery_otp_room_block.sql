-- ============================================================================
-- Migration 028 · Delivery OTP for Room & Block Delivery
-- ----------------------------------------------------------------------------
-- Adds a secure, backend-only store for the 4-digit delivery confirmation OTP
-- used ONLY by Room Delivery (delivery_type='room') and Block Delivery
-- (delivery_type='block') orders.
--
-- SECURITY MODEL (mirrors scratch_card_rewards in migration 021):
--   • The OTP lives in its OWN table, NOT on `orders`.
--   • `orders` has permissive SELECT RLS (the owning customer AND the assigned
--     partner can both read an order row via the anon key / realtime). If the
--     OTP lived on `orders`, the partner could read it directly and bypass the
--     whole "ask the customer" confirmation. A 4-digit code is only 10,000
--     possibilities, so even a hash on `orders` would be trivially brute-forced
--     offline by anyone who can read the row.
--   • Therefore this table has RLS ENABLED with NO anon/authenticated policy →
--     default-deny for every client. Only the service-role backend (which
--     bypasses RLS) can read or write it. The plaintext code is returned to the
--     owning customer ONLY through an ownership-checked backend endpoint, and
--     the hash is NEVER exposed to anyone.
--   • This table is intentionally NOT added to the realtime publication.
--
-- Normal Delivery and every other order type are completely unaffected: no row
-- is ever created for them.
--
-- Safe to re-run (idempotent).
-- ============================================================================

CREATE TABLE IF NOT EXISTS delivery_otps (
  -- One OTP per order. ON DELETE CASCADE keeps this table clean if an order row
  -- is ever hard-deleted.
  order_id               UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,

  -- The 4-digit plaintext code (e.g. '0427' — leading zeros preserved as TEXT).
  -- Stored so the owning customer can re-view it on the tracking screen after a
  -- refresh / re-login. Readable ONLY by the service-role backend.
  otp_code               TEXT NOT NULL,

  -- SHA-256(pepper : salt : code) hex digest used for constant-time verification
  -- (defence in depth — verification never string-compares the plaintext).
  otp_hash               TEXT NOT NULL,
  otp_salt               TEXT NOT NULL,

  -- Delivery type snapshot at generation time ('room' | 'block') for auditing.
  delivery_type          TEXT,

  -- Brute-force protection (per order). `locked_until` is a SOFT, temporary lock
  -- that automatically clears — an order is never permanently locked.
  attempts               INTEGER NOT NULL DEFAULT 0,
  last_attempt_at        TIMESTAMPTZ,
  locked_until           TIMESTAMPTZ,

  -- Exactly-once consumption guard. Set atomically when the OTP is accepted and
  -- the order is marked delivered. A second (concurrent/duplicate) submission
  -- finds verified_at already set and becomes a no-op.
  verified_at            TIMESTAMPTZ,
  verified_by_partner_id UUID REFERENCES partners(id) ON DELETE SET NULL,

  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fast lookup of OTPs a given partner has confirmed (audit / support).
CREATE INDEX IF NOT EXISTS idx_delivery_otps_partner
  ON delivery_otps(verified_by_partner_id)
  WHERE verified_by_partner_id IS NOT NULL;

-- ────────────────────────────────────────────────────────────────────────────
-- Row Level Security — DEFAULT DENY for anon/authenticated clients.
-- No policy is created, so only the service-role backend (bypasses RLS) can
-- touch this table. This is the SAME hard-lock pattern migration 021 uses for
-- scratch_card_rewards.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE delivery_otps ENABLE ROW LEVEL SECURITY;

-- Explicitly drop any policy that may have been added by a previous (wrong) run
-- so re-running this migration always restores the locked-down state.
DROP POLICY IF EXISTS "delivery_otps_all"        ON delivery_otps;
DROP POLICY IF EXISTS "delivery_otps_public"     ON delivery_otps;
DROP POLICY IF EXISTS "service_role_all_delivery_otps" ON delivery_otps;

COMMIT;

-- ============================================================================
-- VERIFICATION
-- ============================================================================
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_name = 'delivery_otps'
ORDER BY ordinal_position;

-- Confirm RLS is enabled and NO policy exists (default-deny for clients).
SELECT relname, relrowsecurity
FROM pg_class
WHERE relname = 'delivery_otps';

SELECT COUNT(*) AS delivery_otps_policies
FROM pg_policies
WHERE tablename = 'delivery_otps';   -- expected: 0

-- ============================================================================
-- ROLLBACK (if needed):
--   DROP TABLE IF EXISTS delivery_otps;
-- ============================================================================
