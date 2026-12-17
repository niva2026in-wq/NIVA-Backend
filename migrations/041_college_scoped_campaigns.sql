-- ============================================================================
-- MIGRATION 041 — College scoping for coupons, hero banners, streak campaigns,
--                 and promotional wallet reward config.
-- ============================================================================
-- (Renamed from 040 → 041 to resolve a numbering collision with the
--  pre-existing 040_college_room_delivery_flag.sql. Independent + additive;
--  order relative to that file does not matter.)
-- PURPOSE
--   Let admins target promotions at a SPECIFIC college (SRM / Amrita / VIT AP)
--   or ALL colleges, while keeping:
--     • Global coupon MANAGEMENT (one coupon list) with per-college ELIGIBILITY.
--     • College-specific hero banners.
--     • College-specific streak campaigns.
--     • GLOBAL core wallet rules, with OPTIONAL per-college promotional reward
--       config overrides.
--
-- MODEL
--   "All colleges" is represented by the ABSENCE of a target:
--     • coupons.college_scope = 'all'           (applicable_college_ids ignored)
--     • hero_banners.college_id   IS NULL       (shown to every college)
--     • streak_campaigns.college_id IS NULL     (applies to every college)
--   A specific college is represented by a concrete id / 'selected' scope.
--
-- BACKFILL (preserves current access — nothing is lost)
--   Every EXISTING coupon  → college_scope defaults to 'all'  → all colleges.
--   Every EXISTING banner   → college_id stays NULL            → all colleges.
--   Every EXISTING campaign → college_id stays NULL            → all colleges.
--   So current customers keep seeing exactly what they see today.
--
-- ISOLATION
--   A college-specific row is served ONLY to that college. The consumer queries
--   filter `college_id IS NULL OR college_id = <customer college>` (banners,
--   streak) and the coupon engine rejects a coupon whose college_scope is
--   'selected' and does not include the customer's college.
--
-- SAFETY: 100% additive + idempotent (IF NOT EXISTS / DROP ... IF EXISTS).
--         No column is dropped/renamed; no existing row is modified.
-- ============================================================================

BEGIN;

-- ── 1 · coupons — per-college eligibility (management stays global) ──────────
-- college_scope: 'all' (default — every college) | 'selected' (only the ids in
-- applicable_college_ids). Defaults make every existing coupon apply to all
-- colleges exactly as today.
ALTER TABLE coupons
  ADD COLUMN IF NOT EXISTS college_scope TEXT NOT NULL DEFAULT 'all';
ALTER TABLE coupons
  ADD COLUMN IF NOT EXISTS applicable_college_ids UUID[] NOT NULL DEFAULT '{}';

-- Keep the scope value sane.
ALTER TABLE coupons DROP CONSTRAINT IF EXISTS coupons_college_scope_check;
ALTER TABLE coupons
  ADD CONSTRAINT coupons_college_scope_check
  CHECK (college_scope IN ('all', 'selected'));

-- ── 2 · hero_banners — target one college (NULL = all colleges) ──────────────
ALTER TABLE hero_banners
  ADD COLUMN IF NOT EXISTS college_id UUID REFERENCES colleges(id) ON DELETE CASCADE;

-- Customer read path: platform + active + (college_id IS NULL OR = customer's).
CREATE INDEX IF NOT EXISTS idx_hero_banners_platform_college
  ON hero_banners (platform, is_active, college_id, display_order);

-- ── 3 · streak_campaigns — target one college (NULL = all colleges) ──────────
ALTER TABLE streak_campaigns
  ADD COLUMN IF NOT EXISTS college_id UUID REFERENCES colleges(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_streak_campaigns_college
  ON streak_campaigns (college_id, is_active, start_date, end_date);

-- ── 4 · wallet_reward_config_college — OPTIONAL per-college promo overrides ───
-- Core wallet rules remain global in wallet_reward_config (id = 1). When a row
-- exists here for a college AND is_active, the reward AMOUNTS/WEIGHTS for that
-- college's orders use these values instead of the global ones. Absence = the
-- college uses the global config (so nothing changes until an admin opts in).
-- The ₹4–₹6 first-order range and the ₹0–₹3 subsequent range are still enforced
-- in code, so these overrides only re-weight within the fixed, safe ranges.
CREATE TABLE IF NOT EXISTS wallet_reward_config_college (
  college_id          UUID PRIMARY KEY REFERENCES colleges(id) ON DELETE CASCADE,
  first_order_amounts INTEGER[] NOT NULL DEFAULT ARRAY[4, 5, 6],
  subsequent_weights  JSONB     NOT NULL DEFAULT '{"0": 40, "1": 30, "2": 20, "3": 10}'::jsonb,
  is_active           BOOLEAN   NOT NULL DEFAULT TRUE,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by          UUID
);

-- updated_at touch trigger (reuse the shared function from earlier migrations).
CREATE OR REPLACE FUNCTION set_updated_at_timestamp()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;
DROP TRIGGER IF EXISTS trg_wallet_reward_cfg_college_updated ON wallet_reward_config_college;
CREATE TRIGGER trg_wallet_reward_cfg_college_updated
  BEFORE UPDATE ON wallet_reward_config_college
  FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- Backend-only (service role). RLS enabled as defense-in-depth, no client policy.
ALTER TABLE wallet_reward_config_college ENABLE ROW LEVEL SECURITY;

COMMIT;

-- ── Verification ─────────────────────────────────────────────────────────────
SELECT column_name
FROM information_schema.columns
WHERE table_name = 'coupons'
  AND column_name IN ('college_scope', 'applicable_college_ids')
ORDER BY column_name;

SELECT
  (SELECT COUNT(*) FROM information_schema.columns WHERE table_name='hero_banners'    AND column_name='college_id') AS hero_has_college,
  (SELECT COUNT(*) FROM information_schema.columns WHERE table_name='streak_campaigns' AND column_name='college_id') AS streak_has_college;

SELECT table_name FROM information_schema.tables
WHERE table_schema='public' AND table_name='wallet_reward_config_college';
