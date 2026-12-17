-- ============================================================================
-- Migration 039 — Admin-managed Home Page category images
-- ============================================================================
-- PURPOSE
--   Adds the `home_category_images` table, which lets admins attach a food
--   photo, display order and an enabled/disabled flag to each category name
--   that restaurant owners have already created in their menus.
--
-- DESIGN CHOICES
--   • Category names come from the existing free-text `menu_items.category`
--     column.  This table does NOT create a new category catalog — it only
--     annotates the categories that already exist in menu items.
--   • `normalized_name` (lower-cased, trimmed) is the join key so that
--     "Biryani", "biryani" and "BIRYANI" all resolve to the same admin entry.
--   • When a category has no row in this table (or `is_active = false`) the
--     customer app falls back to the icon-only chip.
--   • Image storage uses Supabase Storage.  `image_key` holds the storage
--     path/key so the backend can delete the old file on replacement.
--
-- SAFETY: additive, idempotent, preserves all existing data.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS home_category_images (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The category name exactly as entered/curated by the admin.
  category_name    TEXT        NOT NULL,
  -- Normalised (lower + trim) join key — unique so there is never two
  -- admin rows for the same logical category.
  normalized_name  TEXT        NOT NULL UNIQUE,
  -- Supabase Storage public URL.  NULL = not yet uploaded; customer app
  -- falls back to icon chip.
  image_url        TEXT,
  -- Storage object key for deletion on replacement.
  image_key        TEXT,
  -- Lower = shown earlier in the "What's on your mind?" row.
  display_order    INTEGER     NOT NULL DEFAULT 0,
  -- Admin can disable a category without deleting it.
  is_active        BOOLEAN     NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hci_normalized   ON home_category_images (normalized_name);
CREATE INDEX IF NOT EXISTS idx_hci_active_order ON home_category_images (is_active, display_order);

-- ── Updated-at trigger ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION set_updated_at_timestamp()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;

DROP TRIGGER IF EXISTS trg_hci_updated ON home_category_images;
CREATE TRIGGER trg_hci_updated BEFORE UPDATE ON home_category_images
  FOR EACH ROW EXECUTE FUNCTION set_updated_at_timestamp();

-- ── RLS ─────────────────────────────────────────────────────────────────────
-- Public anon read (active rows only) — the customer app reads categories via
-- the backend which uses the service role, but allowing anon reads here is
-- consistent with the hero_banners table posture.
-- Service role has full access.
ALTER TABLE home_category_images ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "hci_public_read_active" ON home_category_images;
CREATE POLICY "hci_public_read_active" ON home_category_images
  FOR SELECT USING (is_active = true);

DROP POLICY IF EXISTS "hci_service_role_all" ON home_category_images;
CREATE POLICY "hci_service_role_all" ON home_category_images
  FOR ALL USING (true) WITH CHECK (true);

SELECT 'home_category_images' AS tbl, COUNT(*) AS rows FROM home_category_images;

COMMIT;
