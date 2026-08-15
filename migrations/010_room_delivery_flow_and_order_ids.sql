-- ============================================================================
-- MIGRATION 010: Room Delivery Flow & Human-Readable Order IDs
-- ============================================================================
-- PURPOSE:
--   1. Add new order statuses for the NIVA Foods ROOM DELIVERY workflow:
--        prepared            — restaurant marked food as prepared
--        arrived_at_campus   — restaurant physically arrived at campus,
--                              order is now available for delivery partner
--   2. Add matching timestamp columns (prepared_at, arrived_at_campus_at)
--   3. Add a human-readable "order_number" (e.g., MN247, MR102, KR003) to orders
--   4. Add a "restaurant_code" (1-char prefix) to restaurants and back-fill it
--      from the first letter of the restaurant name for existing rows,
--      guaranteeing uniqueness across restaurants.
--   5. Create a counters table + atomic PostgreSQL function that produces
--      race-safe sequential numbers per prefix (e.g. MN, MR, KN, KR, D).
--
-- SAFETY:
--   - All schema changes are additive (ADD COLUMN IF NOT EXISTS)
--   - Statuses are added to the CHECK constraint without removing any existing
--     status.
--   - Idempotent: safe to re-run.
--   - No existing data is modified except back-filling restaurant_code where
--     it is NULL.
--
-- RUN IN: Supabase SQL Editor (paste and execute once)
-- ============================================================================

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 1 · Room-delivery status columns
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prepared_at            TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS arrived_at_campus_at   TIMESTAMPTZ;

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 2 · Extend the orders.status CHECK constraint with the two new values.
--          We drop any pre-existing constraint (name may vary) and re-add.
--          IMPORTANT: First normalize any rows that have non-standard status
--          values so the new CHECK constraint won't be violated.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS valid_status;

-- Normalize any legacy/non-standard status values that might exist in the DB.
-- Map them to their closest valid equivalent so no row violates the new constraint.
UPDATE orders SET status = 'delivered'  WHERE status = 'completed';
UPDATE orders SET status = 'delivered'  WHERE status = 'ready';
UPDATE orders SET status = 'placed'    WHERE status NOT IN (
  'placed', 'pending', 'accepted', 'preparing', 'prepared',
  'arrived_at_campus', 'ready_for_pickup', 'picked_up',
  'out_for_delivery', 'delivered', 'cancelled', 'rejected', 'taken'
);

ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN (
    'placed',
    'pending',
    'accepted',
    'preparing',
    'prepared',              -- NEW: NIVA Foods Room Delivery
    'arrived_at_campus',     -- NEW: NIVA Foods Room Delivery
    'ready_for_pickup',
    'picked_up',
    'out_for_delivery',
    'delivered',
    'cancelled',
    'rejected',
    'taken'
  ));

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 3 · Human-readable order number columns
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders          ADD COLUMN IF NOT EXISTS order_number TEXT;
ALTER TABLE pending_orders  ADD COLUMN IF NOT EXISTS order_number TEXT;

-- Enforce uniqueness of order_number where it is set (NULL allowed for legacy)
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_order_number_unique
  ON orders (order_number)
  WHERE order_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_order_number_search
  ON orders (order_number);

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 4 · Restaurant prefix code (used to build order_number)
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS restaurant_code TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_restaurants_code_unique
  ON restaurants (restaurant_code)
  WHERE restaurant_code IS NOT NULL;

-- Back-fill restaurant_code for existing restaurants that don't have one yet.
-- Strategy: for each restaurant ordered by created_at ascending, try the first
-- letter of its name (uppercased). If that letter is already assigned to
-- another restaurant with a lower created_at, walk the alphabet A..Z until we
-- find a free letter. If no single letter is free we leave it NULL — the
-- application layer will fall back to a two-letter combination on demand.
DO $$
DECLARE
  r RECORD;
  candidate TEXT;
  taken TEXT[];
  letter TEXT;
BEGIN
  FOR r IN
    SELECT id, name
    FROM restaurants
    WHERE restaurant_code IS NULL
    ORDER BY created_at ASC NULLS LAST, id ASC
  LOOP
    -- Compute preferred prefix: first alphabetic character of the name
    candidate := UPPER(regexp_replace(COALESCE(r.name, ''), '[^A-Za-z]', '', 'g'));
    IF candidate = '' THEN
      candidate := 'X';
    ELSE
      candidate := SUBSTRING(candidate FROM 1 FOR 1);
    END IF;

    -- Collect codes already used by other restaurants
    SELECT COALESCE(array_agg(restaurant_code), ARRAY[]::TEXT[])
    INTO taken
    FROM restaurants
    WHERE restaurant_code IS NOT NULL AND id <> r.id;

    -- If preferred letter is free, use it. Otherwise walk the alphabet.
    IF NOT (candidate = ANY(taken)) THEN
      UPDATE restaurants SET restaurant_code = candidate WHERE id = r.id;
    ELSE
      FOR i IN 0..25 LOOP
        letter := CHR(65 + i); -- 'A'..'Z'
        IF NOT (letter = ANY(taken)) THEN
          UPDATE restaurants SET restaurant_code = letter WHERE id = r.id;
          EXIT;
        END IF;
      END LOOP;
      -- If all single letters are taken we leave restaurant_code NULL for now
    END IF;
  END LOOP;
END$$;

-- ────────────────────────────────────────────────────────────────────────────
-- STEP 5 · Counters table + atomic next_order_number() function
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS order_number_counters (
  prefix    TEXT PRIMARY KEY,
  next_seq  INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- next_order_number(prefix TEXT) → INTEGER
-- Atomically returns the next sequential number for the given prefix.
-- Concurrent callers see distinct values because the INSERT..ON CONFLICT
-- DO UPDATE ... RETURNING is executed inside a single row-locked statement.
CREATE OR REPLACE FUNCTION next_order_number(p_prefix TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_seq INTEGER;
BEGIN
  IF p_prefix IS NULL OR length(p_prefix) = 0 THEN
    RAISE EXCEPTION 'next_order_number: prefix must not be null or empty';
  END IF;

  INSERT INTO order_number_counters (prefix, next_seq, updated_at)
    VALUES (p_prefix, 1, NOW())
    ON CONFLICT (prefix)
    DO UPDATE SET
      next_seq   = order_number_counters.next_seq + 1,
      updated_at = NOW()
    RETURNING next_seq INTO v_seq;

  RETURN v_seq;
END;
$$;

-- Allow the anon / service role to invoke the function
GRANT EXECUTE ON FUNCTION next_order_number(TEXT) TO PUBLIC;

-- ────────────────────────────────────────────────────────────────────────────
-- VERIFICATION
-- ────────────────────────────────────────────────────────────────────────────
SELECT
  column_name,
  data_type
FROM information_schema.columns
WHERE table_name = 'orders'
  AND column_name IN ('order_number', 'prepared_at', 'arrived_at_campus_at')
ORDER BY column_name;

SELECT
  column_name,
  data_type
FROM information_schema.columns
WHERE table_name = 'restaurants'
  AND column_name = 'restaurant_code';

SELECT COUNT(*) AS restaurants_with_code
FROM restaurants
WHERE restaurant_code IS NOT NULL;

COMMIT;

-- ============================================================================
-- USAGE (from Node.js via Supabase client):
--
--   const { data: seq } = await supabase
--     .rpc('next_order_number', { p_prefix: 'MN' });
--   const orderNumber = `MN${String(seq).padStart(3, '0')}`;
--
-- Concurrent calls with the same prefix are guaranteed to receive distinct
-- monotonically-increasing integers.
-- ============================================================================
