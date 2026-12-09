-- ============================================================================
-- Migration 030 — Backfill historical orders to SRM University AP
--                 + align the third college name to "Amrita AP"
-- ============================================================================
-- CONTEXT
--   Before the customer college-selection system, orders did not carry a
--   structured college. 2143 of 2857 orders currently have college_id = NULL;
--   714 already carry SRM (via the restaurant's single home college). All
--   historical orders belong to SRM University AP.
--
--   This migration:
--     1. Renames the college "Amrita University" → "Amrita AP" (the supported
--        name), idempotently.
--     2. Sets college_id = <SRM University AP id> for every order whose
--        college_id IS NULL — the ACTUAL SRM id is resolved by name (no
--        hardcoded UUID literal).
--
-- SAFETY
--   • Idempotent & re-runnable: touches ONLY rows with a NULL college_id, so
--     orders that already carry a (customer-selected) college are never
--     overwritten — this is the cutoff that protects new orders.
--   • Does NOT change order ids, item snapshots, prices, quantities, payment
--     info, delivery info, statuses, or timestamps — only the college_id FK.
--   • Wrapped in a transaction. Run the BEFORE query, then this block, then
--     the AFTER query, and compare.
--
-- Run in the Supabase SQL editor (service role). DO NOT run against production
-- without approval.
-- ============================================================================

-- ─── BEFORE (run first, record the numbers) ─────────────────────────────────
-- SELECT
--   (SELECT COUNT(*) FROM orders)                                   AS total,
--   (SELECT COUNT(*) FROM orders WHERE college_id IS NULL)          AS null_college,
--   (SELECT COUNT(*) FROM orders o JOIN colleges c ON c.id=o.college_id
--      WHERE c.name='SRM University AP')                            AS srm,
--   (SELECT COUNT(*) FROM orders o JOIN colleges c ON c.id=o.college_id
--      WHERE c.name='VIT AP')                                       AS vit,
--   (SELECT COUNT(*) FROM orders o JOIN colleges c ON c.id=o.college_id
--      WHERE c.name IN ('Amrita AP','Amrita University'))           AS amrita;
-- Expected before: total=2857, null_college=2143, srm=714, vit=0, amrita=0

BEGIN;

-- 1 · Align the third college's name to "Amrita AP". Idempotent (no-op once
--     renamed). UNIQUE(name) prevents duplicates.
UPDATE colleges
   SET name = 'Amrita AP', updated_at = NOW()
 WHERE name = 'Amrita University';

-- 2 · Backfill NULL-college orders to the real SRM University AP record.
DO $$
DECLARE
  srm_id UUID;
  affected INTEGER;
BEGIN
  SELECT id INTO srm_id FROM colleges WHERE name = 'SRM University AP';
  IF srm_id IS NULL THEN
    RAISE EXCEPTION 'SRM University AP college record not found — aborting backfill';
  END IF;

  UPDATE orders SET college_id = srm_id WHERE college_id IS NULL;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RAISE NOTICE 'Backfilled % orders to SRM University AP (%).', affected, srm_id;
END $$;

COMMIT;

-- ─── AFTER (run to verify) ───────────────────────────────────────────────────
-- SELECT
--   (SELECT COUNT(*) FROM orders)                                   AS total,
--   (SELECT COUNT(*) FROM orders WHERE college_id IS NULL)          AS null_college,
--   (SELECT COUNT(*) FROM orders o JOIN colleges c ON c.id=o.college_id
--      WHERE c.name='SRM University AP')                            AS srm;
-- Expected after: total=2857, null_college=0, srm=2857
-- (VIT/Amrita unchanged — only NULLs moved to SRM.)

-- ─── OPTIONAL stricter variant (NOT run by default) ─────────────────────────
-- If you also want to force PRE-LAUNCH orders that already carry a non-SRM
-- college (e.g. test orders) onto SRM, run this ONCE with a fixed cutoff equal
-- to your go-live moment. Do NOT re-run it afterwards, or it will reset
-- legitimately customer-selected colleges created before the next run.
--
-- UPDATE orders SET college_id = (SELECT id FROM colleges WHERE name='SRM University AP')
--  WHERE created_at < TIMESTAMPTZ '2026-12-08 00:00:00+05:30';
