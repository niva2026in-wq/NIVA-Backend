-- ============================================================================
-- MIGRATION 037: Customer Device Tokens for Expo Push Notifications
-- ============================================================================
-- Stores Expo push tokens (ExponentPushToken[...]) for NIVA customer app devices.
--
-- Architecture note:
--   The NIVA customer app uses Expo Push Service (not FCM directly).
--   Expo handles routing to FCM (Android) and APNs (iOS) on our behalf, using
--   the credentials configured in the EAS project dashboard.
--   This decouples the customer app from needing its own Firebase project.
--
--   Restaurant and Partner apps use a SEPARATE device_tokens table with FCM
--   service accounts. Do NOT mix the two tables.
--
-- SAFETY: Additive migration. Idempotent (IF NOT EXISTS throughout).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS customer_device_tokens (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Supabase auth UID — links this token to a specific customer
  customer_id     UUID        NOT NULL,

  -- Expo push token: ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxxxx]
  -- One token per device. UNIQUE enforces one row per physical device.
  push_token      TEXT        NOT NULL UNIQUE,

  -- Platform: 'expo' (Expo Push Service), 'android', 'ios'
  platform        TEXT        NOT NULL DEFAULT 'expo',

  -- Deactivated when Expo reports DeviceNotRegistered or InvalidCredentials
  is_active       BOOLEAN     NOT NULL DEFAULT TRUE,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Row Level Security ────────────────────────────────────────────────────────
-- No customer-side access — the backend API manages this table via the
-- Supabase service-role key. Tokens are security-sensitive (allow sending
-- push notifications to a device) and must NOT be exposed client-side.

ALTER TABLE customer_device_tokens ENABLE ROW LEVEL SECURITY;

-- No SELECT / INSERT / UPDATE policies for authenticated or anon roles.
-- Backend uses SUPABASE_SERVICE_KEY which bypasses RLS entirely.

-- ── Indexes ───────────────────────────────────────────────────────────────────

-- Fast push delivery: all active tokens for a given customer
CREATE INDEX IF NOT EXISTS idx_customer_device_tokens_lookup
  ON customer_device_tokens(customer_id, is_active)
  WHERE is_active = TRUE;

COMMIT;
