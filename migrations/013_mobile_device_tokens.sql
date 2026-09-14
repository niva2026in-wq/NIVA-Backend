-- ============================================================================
-- MIGRATION 013: Mobile Device Tokens for FCM Push Notifications
-- ============================================================================
-- PURPOSE:
--   Stores FCM push tokens for each logged-in mobile device.
--   The backend uses these tokens to send push notifications to the
--   correct restaurant/partner devices when new orders arrive.
--
-- SAFETY:
--   - All columns additive
--   - Safe to re-run (idempotent via CREATE TABLE IF NOT EXISTS)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS device_tokens (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Who owns this token
  role             TEXT        NOT NULL CHECK (role IN ('restaurant_owner', 'partner')),
  restaurant_id    UUID        REFERENCES restaurants(id) ON DELETE CASCADE,
  partner_id       UUID        REFERENCES partners(id)    ON DELETE CASCADE,

  -- The FCM/Expo push token
  -- UNIQUE constraint (not partial) so upsert onConflict: 'push_token' works
  push_token       TEXT        NOT NULL UNIQUE,

  -- Metadata
  platform         TEXT        NOT NULL DEFAULT 'android',
  is_active        BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fast lookup: all active tokens for a restaurant
CREATE INDEX IF NOT EXISTS idx_device_tokens_restaurant
  ON device_tokens(restaurant_id, is_active)
  WHERE is_active = TRUE AND restaurant_id IS NOT NULL;

-- Fast lookup: all active tokens for a partner
CREATE INDEX IF NOT EXISTS idx_device_tokens_partner
  ON device_tokens(partner_id, is_active)
  WHERE is_active = TRUE AND partner_id IS NOT NULL;

-- Fast lookup: all active restaurant_owner tokens
CREATE INDEX IF NOT EXISTS idx_device_tokens_role
  ON device_tokens(role, is_active)
  WHERE is_active = TRUE;

COMMIT;

-- ============================================================================
-- IF THE TABLE ALREADY EXISTS from a previous migration run, the UNIQUE
-- constraint on push_token may be missing. Run this to add it:
--
--   ALTER TABLE device_tokens DROP CONSTRAINT IF EXISTS device_tokens_push_token_key;
--   ALTER TABLE device_tokens ADD CONSTRAINT device_tokens_push_token_key UNIQUE (push_token);
--   DROP INDEX IF EXISTS idx_device_tokens_active_token;
--
-- ============================================================================
