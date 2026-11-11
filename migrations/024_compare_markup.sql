-- ============================================================================
-- Migration 024 — "Other platforms" comparison markup
-- ============================================================================
-- Adds a per-college flat rupee markup used to populate menu_items.original_price
-- (the struck-through "other platforms" price shown on customer cards).
--
--   effective selling price = menu_items.price        (unchanged)
--   comparison price shown  = menu_items.original_price = price + compare_markup_amount
--
-- Default 0 = feature OFF → original_price is left as-is, nothing changes until
-- an admin sets a markup in the Price Controller. Safe to re-run (idempotent).
-- ============================================================================

BEGIN;

ALTER TABLE charge_config
  ADD COLUMN IF NOT EXISTS compare_markup_amount NUMERIC(10,2) NOT NULL DEFAULT 0
    CHECK (compare_markup_amount >= 0);

-- menu_items.original_price is the struck-through comparison price. Ensure the
-- column exists (it is read by every customer card today).
ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS original_price NUMERIC(10,2);

COMMIT;
