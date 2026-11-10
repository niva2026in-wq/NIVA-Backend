-- ════════════════════════════════════════════════════════════════════════════
-- Migration 022 · NIVA Streak (customer loyalty) + Dynamic Hero Banners
-- ════════════════════════════════════════════════════════════════════════════
-- This migration is ADDITIVE and idempotent. It never drops or rewrites any
-- existing table/column, so existing checkout, coupon, wallet, payment and
-- delivery flows are untouched.
--
-- FEATURE 1 — NIVA STREAK
--   A campaign defines a fixed window [start_date, end_date] (duration = X days)
--   and a required number of distinct ordering days (Y). A customer who places
--   eligible orders (any status except cancelled/rejected) on Y distinct IST
--   calendar dates inside the window unlocks ONE reward coupon. The coupon definition lives in the existing
--   `coupons` table (so the live coupon engine computes the discount), gated to
--   the specific customer via the `streak_customer_coupons` entitlement table.
--   Per-customer expiry is computed from the customer's own unlock timestamp and
--   the admin-configured validity (in days).
--
-- FEATURE 2 — HERO BANNERS
--   Admin-managed banners, kept strictly separate per platform ('foods' |
--   'deliveries'). The customer site renders active, in-window banners for the
--   matching platform.
--
-- SECURITY: the backend uses the service-role key (bypasses RLS). RLS is still
-- enabled on every new table as defense-in-depth; customers may read ONLY their
-- own streak rows. Campaign + banner writes are backend/admin-only.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- 0 · coupons table — additive columns for streak reward coupons
-- ────────────────────────────────────────────────────────────────────────────
-- max_discount: optional cap for percentage discounts (₹). NULL = no cap
--   (preserves the current implicit "capped at eligible subtotal" behaviour for
--   all existing coupons, which never set this column).
-- requires_entitlement: TRUE marks a coupon that is NOT a public promo code — it
--   is redeemable only by a customer who holds a valid row in
--   streak_customer_coupons. Defaults FALSE so EVERY existing coupon stays a
--   normal global promo with identical behaviour.
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_discount DECIMAL(10,2);
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS requires_entitlement BOOLEAN NOT NULL DEFAULT FALSE;

-- ────────────────────────────────────────────────────────────────────────────
-- 1 · streak_campaigns — admin-configured loyalty campaigns
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS streak_campaigns (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 TEXT NOT NULL,
  description          TEXT,
  -- X: the campaign window length in days (informational; the authoritative
  -- window is [start_date, end_date]). Y: distinct ordering days required.
  duration_days        INTEGER NOT NULL CHECK (duration_days > 0),
  required_days        INTEGER NOT NULL CHECK (required_days > 0),
  -- The reward coupon definition row in the existing `coupons` table.
  coupon_id            UUID REFERENCES coupons(id) ON DELETE SET NULL,
  coupon_code          TEXT,                       -- snapshot of the reward code
  -- Days the unlocked coupon stays valid, measured from each customer's own
  -- unlock timestamp. Admin-controlled; never hardcoded.
  coupon_validity_days INTEGER NOT NULL CHECK (coupon_validity_days > 0),
  start_date           TIMESTAMPTZ NOT NULL,
  end_date             TIMESTAMPTZ NOT NULL,
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date > start_date),
  CHECK (required_days <= duration_days)
);

CREATE INDEX IF NOT EXISTS idx_streak_campaigns_active
  ON streak_campaigns (is_active, start_date, end_date);

-- ────────────────────────────────────────────────────────────────────────────
-- 2 · streak_participants — per-customer progress cache (recomputed on sync)
-- ────────────────────────────────────────────────────────────────────────────
-- This is a derived/cache table: progress is always recomputed from `orders`
-- (the source of truth) during sync and upserted here so admin listings and the
-- customer card can read without re-scanning orders every time.
CREATE TABLE IF NOT EXISTS streak_participants (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id      UUID NOT NULL REFERENCES streak_campaigns(id) ON DELETE CASCADE,
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  completed_days   INTEGER NOT NULL DEFAULT 0,
  -- Distinct IST date strings ('YYYY-MM-DD') that qualified, for day indicators.
  qualifying_dates JSONB NOT NULL DEFAULT '[]'::jsonb,
  status           TEXT NOT NULL DEFAULT 'in_progress'
                     CHECK (status IN ('in_progress', 'completed')),
  completed_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_streak_participants_campaign
  ON streak_participants (campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_streak_participants_customer
  ON streak_participants (customer_id);

-- ────────────────────────────────────────────────────────────────────────────
-- 3 · streak_customer_coupons — per-customer reward entitlement
-- ────────────────────────────────────────────────────────────────────────────
-- One row = one customer has unlocked the reward for one campaign. The UNIQUE
-- (campaign_id, customer_id) constraint is the DB-level guarantee that a
-- customer can NEVER receive two rewards from the same campaign, no matter how
-- many duplicate sync calls / order events fire.
CREATE TABLE IF NOT EXISTS streak_customer_coupons (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id       UUID NOT NULL REFERENCES streak_campaigns(id) ON DELETE CASCADE,
  customer_id       UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  coupon_id         UUID REFERENCES coupons(id) ON DELETE SET NULL,
  coupon_code       TEXT NOT NULL,              -- snapshot (survives coupon edits)
  unlocked_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- expires_at = unlocked_at + campaign.coupon_validity_days (computed in app).
  expires_at        TIMESTAMPTZ NOT NULL,
  redeemed_at       TIMESTAMPTZ,
  redeemed_order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_streak_coupons_customer
  ON streak_customer_coupons (customer_id);
-- Fast entitlement lookup at checkout: "does this customer hold this coupon?"
CREATE INDEX IF NOT EXISTS idx_streak_coupons_coupon_customer
  ON streak_customer_coupons (coupon_id, customer_id);

-- ────────────────────────────────────────────────────────────────────────────
-- 4 · hero_banners — admin-managed, per-platform carousel slides
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS hero_banners (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Strictly one of the two customer platforms; never mixed.
  platform      TEXT NOT NULL CHECK (platform IN ('foods', 'deliveries')),
  image_url     TEXT NOT NULL,
  image_key     TEXT,                            -- R2 object key, for deletion
  title         TEXT,
  description   TEXT,
  button_text   TEXT,
  redirect_link TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  start_date    TIMESTAMPTZ,                     -- optional schedule window start
  end_date      TIMESTAMPTZ,                     -- optional schedule window end
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Customer display ordering: platform → display_order → newest first.
CREATE INDEX IF NOT EXISTS idx_hero_banners_platform_order
  ON hero_banners (platform, is_active, display_order, created_at DESC);

-- ────────────────────────────────────────────────────────────────────────────
-- 5 · updated_at touch triggers (match existing table conventions)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION set_updated_at_timestamp()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_streak_campaigns_updated ON streak_campaigns;
CREATE TRIGGER trg_streak_campaigns_updated BEFORE UPDATE ON streak_campaigns
  FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

DROP TRIGGER IF EXISTS trg_streak_participants_updated ON streak_participants;
CREATE TRIGGER trg_streak_participants_updated BEFORE UPDATE ON streak_participants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

DROP TRIGGER IF EXISTS trg_streak_coupons_updated ON streak_customer_coupons;
CREATE TRIGGER trg_streak_coupons_updated BEFORE UPDATE ON streak_customer_coupons
  FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

DROP TRIGGER IF EXISTS trg_hero_banners_updated ON hero_banners;
CREATE TRIGGER trg_hero_banners_updated BEFORE UPDATE ON hero_banners
  FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- ────────────────────────────────────────────────────────────────────────────
-- 6 · Row Level Security
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE streak_campaigns        ENABLE ROW LEVEL SECURITY;
ALTER TABLE streak_participants     ENABLE ROW LEVEL SECURITY;
ALTER TABLE streak_customer_coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE hero_banners            ENABLE ROW LEVEL SECURITY;

-- Customers may READ active campaigns (defense in depth; the backend still
-- serves campaign data via the service key). No INSERT/UPDATE/DELETE policy →
-- writes are backend/admin-only.
DROP POLICY IF EXISTS "streak_campaigns_read_active" ON streak_campaigns;
CREATE POLICY "streak_campaigns_read_active" ON streak_campaigns
  FOR SELECT USING (is_active = TRUE);

-- Customers may READ only their own progress + entitlement rows.
DROP POLICY IF EXISTS "streak_participants_owner_read" ON streak_participants;
CREATE POLICY "streak_participants_owner_read" ON streak_participants
  FOR SELECT USING (auth.uid() = customer_id);

DROP POLICY IF EXISTS "streak_coupons_owner_read" ON streak_customer_coupons;
CREATE POLICY "streak_coupons_owner_read" ON streak_customer_coupons
  FOR SELECT USING (auth.uid() = customer_id);

-- Anyone (incl. anon) may READ active hero banners; the customer site may also
-- read them directly if ever needed. Writes remain backend/admin-only.
DROP POLICY IF EXISTS "hero_banners_read_active" ON hero_banners;
CREATE POLICY "hero_banners_read_active" ON hero_banners
  FOR SELECT USING (is_active = TRUE);

COMMIT;

-- ────────────────────────────────────────────────────────────────────────────
-- Verification
-- ────────────────────────────────────────────────────────────────────────────
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN (
    'streak_campaigns', 'streak_participants',
    'streak_customer_coupons', 'hero_banners'
  )
ORDER BY table_name;

SELECT column_name
FROM information_schema.columns
WHERE table_name = 'coupons'
  AND column_name IN ('max_discount', 'requires_entitlement')
ORDER BY column_name;
