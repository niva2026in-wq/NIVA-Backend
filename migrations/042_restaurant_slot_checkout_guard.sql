-- ============================================================================
-- MIGRATION 042: Enforce per-restaurant slot availability AT CHECKOUT
-- ============================================================================
-- BUG
--   A restaurant can turn OFF a specific delivery slot for its college
--   (restaurant_slot_availability.is_available = false), but customers could
--   still place orders for that restaurant in that slot. The customer READ
--   path (slotService.listSlotInstances) correctly greys the slot out, but the
--   order-creation guard trigger (orders_slot_guard, migration 026) only
--   validated the GLOBAL slot_instance (is_active / not-started / capacity) and
--   NEVER consulted restaurant_slot_availability. So a stale/forged checkout
--   slipped straight through.
--
-- FIX (additive, idempotent, race-safe, path-independent)
--   Extend orders_slot_guard() so that, for a scheduled slot order, it first
--   rejects the insert when an explicit disabling row exists for
--   (NEW.restaurant_id, NEW.slot_instance_id). The check runs INSIDE the same
--   BEFORE INSERT trigger as the capacity reservation, so every payment path
--   (website, mobile, webhook, COD) is covered and no stale client availability
--   can bypass it. The slot_instance is college-specific, so this is inherently
--   scoped to the exact restaurant + exact college + exact slot; other
--   restaurants and the same restaurant at other colleges are unaffected.
--
-- OPT-OUT MODEL (unchanged)
--   Absence of a restaurant_slot_availability row = available. Only an explicit
--   is_available = false blocks ordering. Re-enabling (is_available = true, or
--   deleting the row) immediately allows new orders again.
--
-- PRESERVED
--   - Existing capacity reservation + snapshot fill are byte-for-byte unchanged.
--   - Existing orders are untouched (BEFORE INSERT only; no backfill, no writes
--     to historical rows). A later disable never cancels an existing order.
--   - Available-Now / legacy orders (order_mode <> 'scheduled') are unaffected.
--   - The raised ERRCODE stays 'check_violation' (SQLSTATE 23514) so the
--     existing application error mapping in lib/paymentService.js
--     (insertOrderWithFallback) already classifies it as slotUnavailable.
--
-- SAFETY: CREATE OR REPLACE + DROP/CREATE TRIGGER — safe to re-run.
-- RUN IN: Supabase SQL Editor -> paste and execute once.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION orders_slot_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  inst slot_instances%ROWTYPE;
BEGIN
  IF COALESCE(NEW.order_mode, '') = 'scheduled' AND NEW.slot_instance_id IS NOT NULL THEN

    -- ── NEW: per-restaurant slot availability (restaurant turned this slot off)
    -- Reject BEFORE reserving capacity so a disabled slot never consumes a unit.
    -- Scoped to the exact (restaurant, slot_instance); the slot_instance is
    -- college-specific, so this never affects other restaurants or the same
    -- restaurant's slots at other colleges. Absent row = available (opt-out).
    IF NEW.restaurant_id IS NOT NULL AND EXISTS (
      SELECT 1
        FROM restaurant_slot_availability rsa
       WHERE rsa.slot_instance_id = NEW.slot_instance_id
         AND rsa.restaurant_id    = NEW.restaurant_id
         AND rsa.is_available     = false
    ) THEN
      RAISE EXCEPTION 'SLOT_UNAVAILABLE_RESTAURANT_DISABLED'
        USING ERRCODE = 'check_violation',
              HINT = 'This restaurant is not accepting orders for the selected time slot.';
    END IF;

    -- ── Capacity reservation + active/not-started guard (UNCHANGED from 026).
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

    -- ── Immutable slot snapshot (UNCHANGED from 026).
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

COMMIT;

-- ============================================================================
-- ROLLBACK (manual, if ever needed): re-apply the migration 026 definition of
-- orders_slot_guard() (without the restaurant_slot_availability check).
-- ============================================================================
