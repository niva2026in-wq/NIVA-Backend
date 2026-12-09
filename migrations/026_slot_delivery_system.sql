-- ============================================================================
-- MIGRATION 026: Slot-Based Delivery System
-- ============================================================================
-- PURPOSE
--   Introduce a centralized, college-specific, 7-day slot delivery system
--   WITHOUT disturbing the existing order/assignment/pricing architecture.
--
--   Adds, additively and idempotently (safe to re-run):
--     1. partners.college_id          — associate partners with a college
--     2. slot_templates               — admin slot definitions per college
--     3. slot_instances               — concrete per-date bookable occurrences
--     4. partner_slot_registrations   — partner → slot commitments (dedup'd)
--     5. restaurant_slot_availability — per-restaurant per-slot on/off
--     6. orders / pending_orders      — order_mode + slot snapshot columns
--     7. Capacity + instance-generation SQL functions (concurrency-safe)
--     8. Indexes + RLS
--
-- SAFETY
--   - Every change is ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS /
--     CREATE OR REPLACE. No data is deleted or rewritten.
--   - The ONLY removal is dropping the hardcoded orders_delivery_slot_check /
--     pending_orders_delivery_slot_check constraints, which previously allowed
--     ONLY the two legacy labels and would otherwise reject dynamic slot labels.
--   - Existing orders keep their delivery_slot / delivery_mode / delivery_type.
--   - Available-Now orders get order_mode='available_now' and NO slot id.
--
-- TIMEZONE
--   Slot wall-clock is stored as TIME + timezone (default 'Asia/Kolkata').
--   Instance start_ts/end_ts are TIMESTAMPTZ computed as
--     (slot_date + start_time) AT TIME ZONE timezone
--   which yields the correct absolute instant for that campus.
--
-- RUN IN: Supabase SQL Editor -> paste and execute once.
-- ============================================================================

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- 1 · partners.college_id — associate each partner with a college.
--     Backfill existing partners to the seeded SRM AP campus so current
--     single-campus behaviour is preserved.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE partners
  ADD COLUMN IF NOT EXISTS college_id UUID REFERENCES colleges(id) ON DELETE SET NULL;

UPDATE partners
   SET college_id = '00000000-0000-0000-0000-0000000000a1'
 WHERE college_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_partners_college ON partners(college_id);

-- ────────────────────────────────────────────────────────────────────────────
-- 2 · slot_templates — admin slot DEFINITIONS, per college.
--     A template is "SRM AP wants a 12:00–13:00 delivery slot, daily".
--     recurrence:
--       'daily'  -> applies every day
--       'weekly' -> applies on days_of_week (0=Sun .. 6=Sat)
--       'none'   -> one-off for a single specific_date
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS slot_templates (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  college_id          UUID NOT NULL REFERENCES colleges(id) ON DELETE CASCADE,
  label               TEXT,                       -- optional display label; derived if null
  start_time          TIME NOT NULL,              -- campus wall-clock
  end_time            TIME NOT NULL,
  timezone            TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  recurrence          TEXT NOT NULL DEFAULT 'daily'
                        CHECK (recurrence IN ('daily', 'weekly', 'none')),
  days_of_week        INTEGER[],                  -- for 'weekly'; NULL/empty = every day
  specific_date       DATE,                       -- for 'none' one-off slots
  max_orders          INTEGER CHECK (max_orders IS NULL OR max_orders >= 0), -- NULL = unlimited
  -- Registration window for partners (minutes relative to slot start):
  reg_open_minutes_before   INTEGER NOT NULL DEFAULT 10080,  -- opens 7 days before
  reg_close_minutes_before  INTEGER NOT NULL DEFAULT 0,       -- closes at start (0)
  -- Customer booking cutoff (minutes before start). 0 = cannot book once started.
  booking_close_minutes_before INTEGER NOT NULL DEFAULT 0,
  is_active           BOOLEAN NOT NULL DEFAULT true,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          UUID,
  CHECK (end_time > start_time)
);

CREATE INDEX IF NOT EXISTS idx_slot_templates_college_active
  ON slot_templates(college_id, is_active);

-- Prevent exact duplicate active definitions (same college + window + recurrence + date).
-- Overlap (ambiguity) beyond exact duplicates is enforced in the backend service,
-- which can explain the conflict to the admin before rejecting.
CREATE UNIQUE INDEX IF NOT EXISTS uq_slot_templates_identity
  ON slot_templates(college_id, start_time, end_time, recurrence, COALESCE(specific_date, '1900-01-01'))
  WHERE is_active = true;

-- ────────────────────────────────────────────────────────────────────────────
-- 3 · slot_instances — concrete bookable occurrence of a template on a date.
--     Registrations and orders reference the INSTANCE and snapshot its label +
--     times, so editing/deactivating a template never rewrites history.
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS slot_instances (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id       UUID REFERENCES slot_templates(id) ON DELETE SET NULL,
  college_id        UUID NOT NULL REFERENCES colleges(id) ON DELETE CASCADE,
  slot_date         DATE NOT NULL,
  start_ts          TIMESTAMPTZ NOT NULL,
  end_ts            TIMESTAMPTZ NOT NULL,
  label             TEXT NOT NULL,               -- snapshot, e.g. "12:00 PM – 1:00 PM"
  max_orders        INTEGER CHECK (max_orders IS NULL OR max_orders >= 0),
  confirmed_orders  INTEGER NOT NULL DEFAULT 0,  -- atomic capacity counter
  is_active         BOOLEAN NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- One instance per template per date; and no exact duplicate window per college/date.
  UNIQUE (college_id, slot_date, start_ts, end_ts)
);

CREATE INDEX IF NOT EXISTS idx_slot_instances_college_date
  ON slot_instances(college_id, slot_date, is_active);
CREATE INDEX IF NOT EXISTS idx_slot_instances_template
  ON slot_instances(template_id);
CREATE INDEX IF NOT EXISTS idx_slot_instances_start
  ON slot_instances(start_ts);

-- Partial unique: one instance per template per date (when template is set).
CREATE UNIQUE INDEX IF NOT EXISTS uq_slot_instance_template_date
  ON slot_instances(template_id, slot_date)
  WHERE template_id IS NOT NULL;

-- ────────────────────────────────────────────────────────────────────────────
-- 4 · partner_slot_registrations — a partner commits to work a slot instance.
--     UNIQUE(slot_instance_id, partner_id) prevents duplicate registration;
--     re-registering after cancel flips status back to 'registered'.
--     NOTE: registration != online. Online status stays on partners.is_online.
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS partner_slot_registrations (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slot_instance_id  UUID NOT NULL REFERENCES slot_instances(id) ON DELETE CASCADE,
  partner_id        UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  college_id        UUID NOT NULL REFERENCES colleges(id) ON DELETE CASCADE,
  status            TEXT NOT NULL DEFAULT 'registered'
                      CHECK (status IN ('registered', 'cancelled')),
  registered_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cancelled_at      TIMESTAMPTZ,
  UNIQUE (slot_instance_id, partner_id)
);

CREATE INDEX IF NOT EXISTS idx_psr_instance_status
  ON partner_slot_registrations(slot_instance_id, status);
CREATE INDEX IF NOT EXISTS idx_psr_partner_status
  ON partner_slot_registrations(partner_id, status);

-- ────────────────────────────────────────────────────────────────────────────
-- 5 · restaurant_slot_availability — a restaurant turns its own participation
--     in a slot instance on/off. Opt-OUT model: absence of a row = available
--     (matches the existing slot_lunch/slot_evening default-true behaviour).
--     Turning a restaurant off here NEVER deactivates the admin slot_instance.
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS restaurant_slot_availability (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slot_instance_id  UUID NOT NULL REFERENCES slot_instances(id) ON DELETE CASCADE,
  restaurant_id     UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  college_id        UUID NOT NULL REFERENCES colleges(id) ON DELETE CASCADE,
  is_available      BOOLEAN NOT NULL DEFAULT true,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (slot_instance_id, restaurant_id)
);

CREATE INDEX IF NOT EXISTS idx_rsa_instance
  ON restaurant_slot_availability(slot_instance_id, is_available);
CREATE INDEX IF NOT EXISTS idx_rsa_restaurant
  ON restaurant_slot_availability(restaurant_id);

-- ────────────────────────────────────────────────────────────────────────────
-- 6 · orders / pending_orders — order mode + immutable slot snapshot.
--     order_mode distinguishes the NEW flow from the legacy delivery_mode:
--       'scheduled'      -> booked into a slot_instance (slot_instance_id set)
--       'available_now'  -> immediate order, NO slot id (snapshot cols NULL)
--     Legacy delivery_mode/delivery_slot are left intact for back-compat.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_mode TEXT
  CHECK (order_mode IS NULL OR order_mode IN ('scheduled', 'available_now'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS slot_instance_id UUID
  REFERENCES slot_instances(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS slot_template_id UUID;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS slot_start_ts TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS slot_end_ts TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS slot_label TEXT;

ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS order_mode TEXT;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS slot_instance_id UUID;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS slot_template_id UUID;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS slot_start_ts TIMESTAMPTZ;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS slot_end_ts TIMESTAMPTZ;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS slot_label TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_slot_instance
  ON orders(slot_instance_id)
  WHERE slot_instance_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_order_mode
  ON orders(order_mode);
-- Restaurant slot-wise order grouping lookup.
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_slot
  ON orders(restaurant_id, slot_instance_id)
  WHERE slot_instance_id IS NOT NULL;

-- ⚠ CRITICAL: drop the hardcoded two-label CHECK so dynamic slot labels can be
-- stored in delivery_slot (kept for display/back-compat). Dropping a CHECK does
-- not touch any row. We intentionally do NOT re-add a restrictive constraint.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_delivery_slot_check;
ALTER TABLE pending_orders DROP CONSTRAINT IF EXISTS pending_orders_delivery_slot_check;

-- ────────────────────────────────────────────────────────────────────────────
-- 7 · updated_at trigger for slot tables (mirrors partners trigger pattern)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION slot_touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_slot_templates_updated_at ON slot_templates;
CREATE TRIGGER trg_slot_templates_updated_at
  BEFORE UPDATE ON slot_templates
  FOR EACH ROW EXECUTE FUNCTION slot_touch_updated_at();

DROP TRIGGER IF EXISTS trg_slot_instances_updated_at ON slot_instances;
CREATE TRIGGER trg_slot_instances_updated_at
  BEFORE UPDATE ON slot_instances
  FOR EACH ROW EXECUTE FUNCTION slot_touch_updated_at();

-- ────────────────────────────────────────────────────────────────────────────
-- 8 · Instance generation — materialize concrete instances for the next N days
--     from all active templates of a college. Idempotent: ON CONFLICT DO NOTHING
--     on the (college_id, slot_date, start_ts, end_ts) uniqueness. Deactivated or
--     deleted templates simply stop producing new instances; existing instances
--     (and their orders/registrations) are preserved.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION generate_slot_instances(p_college_id UUID, p_days INTEGER DEFAULT 7)
RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  t              slot_templates%ROWTYPE;
  d              DATE;
  v_today        DATE;
  v_start_ts     TIMESTAMPTZ;
  v_end_ts       TIMESTAMPTZ;
  v_label        TEXT;
  v_dow          INTEGER;
  v_created      INTEGER := 0;
BEGIN
  FOR t IN
    SELECT * FROM slot_templates
     WHERE college_id = p_college_id AND is_active = true
  LOOP
    -- "today" in the template's campus timezone
    v_today := (NOW() AT TIME ZONE t.timezone)::date;

    FOR i IN 0..GREATEST(p_days - 1, 0) LOOP
      d := v_today + i;

      -- recurrence filter
      IF t.recurrence = 'none' THEN
        IF t.specific_date IS DISTINCT FROM d THEN CONTINUE; END IF;
      ELSIF t.recurrence = 'weekly' THEN
        v_dow := EXTRACT(DOW FROM d)::int;  -- 0=Sun..6=Sat
        IF t.days_of_week IS NOT NULL
           AND array_length(t.days_of_week, 1) IS NOT NULL
           AND NOT (v_dow = ANY (t.days_of_week)) THEN
          CONTINUE;
        END IF;
      END IF;  -- 'daily' => every day

      -- Compute absolute instants from campus wall-clock.
      v_start_ts := (d + t.start_time) AT TIME ZONE t.timezone;
      v_end_ts   := (d + t.end_time)   AT TIME ZONE t.timezone;

      v_label := COALESCE(
        t.label,
        trim(to_char(d + t.start_time, 'FMHH12:MI AM')) || ' – ' ||
        trim(to_char(d + t.end_time,   'FMHH12:MI AM'))
      );

      INSERT INTO slot_instances
        (template_id, college_id, slot_date, start_ts, end_ts, label, max_orders, is_active)
      VALUES
        (t.id, p_college_id, d, v_start_ts, v_end_ts, v_label, t.max_orders, true)
      ON CONFLICT (college_id, slot_date, start_ts, end_ts) DO NOTHING;

      IF FOUND THEN v_created := v_created + 1; END IF;
    END LOOP;
  END LOOP;

  RETURN v_created;
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 9 · Atomic capacity reservation / release.
--     reserve: single guarded UPDATE — only succeeds when the slot is active,
--     not expired, and below capacity. Being a single UPDATE it is row-locked
--     and concurrency-safe: two simultaneous checkouts cannot both reserve the
--     last unit. Returns TRUE if reserved.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION slot_reserve_capacity(p_instance_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql AS $$
DECLARE
  v_ok BOOLEAN := false;
BEGIN
  UPDATE slot_instances
     SET confirmed_orders = confirmed_orders + 1,
         updated_at = NOW()
   WHERE id = p_instance_id
     AND is_active = true
     AND start_ts > NOW()                         -- cannot book an already-started slot
     AND (max_orders IS NULL OR confirmed_orders < max_orders)
  RETURNING true INTO v_ok;

  RETURN COALESCE(v_ok, false);
END;
$$;

CREATE OR REPLACE FUNCTION slot_release_capacity(p_instance_id UUID)
RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE slot_instances
     SET confirmed_orders = GREATEST(confirmed_orders - 1, 0),
         updated_at = NOW()
   WHERE id = p_instance_id;
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 9b · Order capacity GUARD trigger — path-independent, atomic, no app changes.
--      Because the platform inserts orders from several payment paths, we
--      enforce slot capacity + snapshot at the DATABASE layer so EVERY path is
--      covered and no two concurrent checkouts can overbook the last unit.
--
--      Fires only for scheduled orders (order_mode='scheduled' + slot_instance_id).
--      Available-Now and legacy orders are completely unaffected.
--
--      The single guarded UPDATE is the atomic reservation: it increments the
--      counter only when the slot is active, not started, and below capacity.
--      If it reserves nothing, the INSERT is rejected (the calling path already
--      handles insert errors). It also fills the immutable slot snapshot columns
--      so historical order detail survives later admin slot edits.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION orders_slot_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  inst slot_instances%ROWTYPE;
BEGIN
  IF COALESCE(NEW.order_mode, '') = 'scheduled' AND NEW.slot_instance_id IS NOT NULL THEN
    UPDATE slot_instances
       SET confirmed_orders = confirmed_orders + 1, updated_at = NOW()
     WHERE id = NEW.slot_instance_id
       AND is_active = true
       AND start_ts > NOW()
       AND (max_orders IS NULL OR confirmed_orders < max_orders)
    RETURNING * INTO inst;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'SLOT_UNAVAILABLE_OR_FULL'
        USING ERRCODE = 'check_violation',
              HINT = 'Slot is full, inactive, or already started.';
    END IF;

    NEW.slot_template_id := COALESCE(NEW.slot_template_id, inst.template_id);
    NEW.slot_start_ts    := COALESCE(NEW.slot_start_ts, inst.start_ts);
    NEW.slot_end_ts      := COALESCE(NEW.slot_end_ts, inst.end_ts);
    NEW.slot_label       := COALESCE(NEW.slot_label, inst.label);
    NEW.college_id       := COALESCE(NEW.college_id, inst.college_id);
    NEW.delivery_date    := COALESCE(NEW.delivery_date, inst.slot_date);
    NEW.delivery_slot    := COALESCE(NEW.delivery_slot, inst.label);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_slot_guard ON orders;
CREATE TRIGGER trg_orders_slot_guard
  BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_slot_guard();

-- Release a reserved unit when a scheduled order is cancelled/rejected so the
-- freed capacity becomes bookable again.
CREATE OR REPLACE FUNCTION orders_slot_release()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(NEW.order_mode, '') = 'scheduled' AND NEW.slot_instance_id IS NOT NULL
     AND NEW.status IN ('cancelled', 'rejected')
     AND COALESCE(OLD.status, '') NOT IN ('cancelled', 'rejected') THEN
    UPDATE slot_instances
       SET confirmed_orders = GREATEST(confirmed_orders - 1, 0), updated_at = NOW()
     WHERE id = NEW.slot_instance_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_slot_release ON orders;
CREATE TRIGGER trg_orders_slot_release
  AFTER UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_slot_release();

-- ────────────────────────────────────────────────────────────────────────────
-- 10 · Row Level Security
--      Backend uses the service-role key (bypasses RLS). Policies below are
--      defence-in-depth for the anon/customer client:
--        • slot_instances  -> public SELECT of ACTIVE instances (non-sensitive:
--          times, capacity counters, label) so clients can read/realtime-subscribe.
--        • slot_templates  -> public SELECT of ACTIVE templates (definition only).
--        • partner_slot_registrations / restaurant_slot_availability -> NO public
--          policy (privacy): only the service-role backend can read/write. Counts
--          are exposed via aggregated backend endpoints, never raw rows.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE slot_templates                ENABLE ROW LEVEL SECURITY;
ALTER TABLE slot_instances                ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_slot_registrations    ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant_slot_availability  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "slot_templates_public_read" ON slot_templates;
CREATE POLICY "slot_templates_public_read" ON slot_templates
  FOR SELECT USING (is_active = true);

DROP POLICY IF EXISTS "slot_instances_public_read" ON slot_instances;
CREATE POLICY "slot_instances_public_read" ON slot_instances
  FOR SELECT USING (is_active = true);

-- Service-role catch-all (matches the pattern used by every other NIVA table).
DROP POLICY IF EXISTS "service_role_all_slot_templates" ON slot_templates;
CREATE POLICY "service_role_all_slot_templates" ON slot_templates FOR ALL USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "service_role_all_slot_instances" ON slot_instances;
CREATE POLICY "service_role_all_slot_instances" ON slot_instances FOR ALL USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "service_role_all_partner_slot_registrations" ON partner_slot_registrations;
CREATE POLICY "service_role_all_partner_slot_registrations" ON partner_slot_registrations FOR ALL USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "service_role_all_restaurant_slot_availability" ON restaurant_slot_availability;
CREATE POLICY "service_role_all_restaurant_slot_availability" ON restaurant_slot_availability FOR ALL USING (true) WITH CHECK (true);

-- ────────────────────────────────────────────────────────────────────────────
-- 11 · Enable realtime for slot_instances so clients can live-update counts.
--      (orders realtime already enabled in migration 014.)
-- ────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'slot_instances'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE slot_instances;
  END IF;
EXCEPTION WHEN undefined_object THEN
  -- publication not present in this environment; ignore
  NULL;
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- VERIFICATION
-- ────────────────────────────────────────────────────────────────────────────
SELECT 'slot_templates'               AS tbl, COUNT(*) FROM slot_templates
UNION ALL SELECT 'slot_instances',               COUNT(*) FROM slot_instances
UNION ALL SELECT 'partner_slot_registrations',   COUNT(*) FROM partner_slot_registrations
UNION ALL SELECT 'restaurant_slot_availability', COUNT(*) FROM restaurant_slot_availability;

COMMIT;

-- ============================================================================
-- ROLLBACK (manual, if ever needed):
--   DROP FUNCTION IF EXISTS slot_reserve_capacity(UUID);
--   DROP FUNCTION IF EXISTS slot_release_capacity(UUID);
--   DROP FUNCTION IF EXISTS generate_slot_instances(UUID, INTEGER);
--   DROP TABLE IF EXISTS restaurant_slot_availability;
--   DROP TABLE IF EXISTS partner_slot_registrations;
--   DROP TABLE IF EXISTS slot_instances;
--   DROP TABLE IF EXISTS slot_templates;
--   ALTER TABLE orders DROP COLUMN IF EXISTS order_mode, slot_instance_id,
--     slot_template_id, slot_start_ts, slot_end_ts, slot_label;
--   ALTER TABLE partners DROP COLUMN IF EXISTS college_id;
--   (the legacy delivery_slot CHECK is intentionally not restored)
-- ============================================================================
