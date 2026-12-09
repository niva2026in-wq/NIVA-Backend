-- Migration 033 — Backfill customers.college_id from free-text college name
-- =========================================================================
-- BACKGROUND
-- ----------
-- Prior to the college-id resolution fix (implemented server-side in the
-- customers upsert/update endpoints), 993/1000 customers had college_id = NULL
-- and a free-text `college` field such as "SRM University" (which does NOT
-- match the canonical DB name "SRM University AP", so the exact-match join
-- failed and no college_id was ever populated).
--
-- After this migration every customer whose `college` text exactly matches
-- (case-insensitively) one of the three active college names will have a
-- correctly resolved college_id.  Customers with an unrecognised or blank
-- `college` value are left unchanged (college_id stays NULL).
--
-- SAFE TO RUN MULTIPLE TIMES — the WHERE clause constrains to rows that
-- actually need updating, so re-runs are no-ops.
--
-- APPROVAL REQUIRED — do NOT auto-run; execute manually in the Supabase SQL
-- editor or via psql after the user has reviewed and confirmed.
-- =========================================================================

-- Preview: how many rows would be updated
-- (comment out before running the actual UPDATE)
/*
SELECT
  c.id,
  c.email,
  c.college,
  col.id   AS resolved_college_id,
  col.name AS resolved_college_name
FROM customers c
JOIN colleges col
  ON lower(trim(col.name)) = lower(trim(c.college))
 AND col.is_active = true
WHERE c.college_id IS NULL
  AND c.college IS NOT NULL
  AND trim(c.college) <> ''
ORDER BY col.name, c.email;
*/

-- Actual backfill
UPDATE customers
SET
  college_id = col.id,
  -- Canonicalise the college name to the exact DB spelling while we're here.
  college    = col.name
FROM colleges col
WHERE lower(trim(col.name)) = lower(trim(customers.college))
  AND col.is_active = true
  -- Only rows that actually need work.
  AND customers.college_id IS NULL
  AND customers.college IS NOT NULL
  AND trim(customers.college) <> '';

-- Verification: show the new distribution
SELECT
  col.name   AS college,
  count(*)   AS customers_now_resolved
FROM customers c
JOIN colleges col ON col.id = c.college_id
GROUP BY col.name
ORDER BY col.name;
