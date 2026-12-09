-- ============================================================================
-- MIGRATION 027: Slot Deletion Synchronization Fix
-- ============================================================================
-- PURPOSE
--   Clean up data left behind by the previous slot-deletion behaviour and make
--   deletions propagate immediately through Supabase Realtime.
--
-- BACKGROUND (root cause)
--   A delivery slot is shown in the Partner App / Restaurant App / Customer site
--   / Admin Panel from its concrete `slot_instances`, NOT from the `slot_templates`
--   definition. `slot_instances.template_id` is declared ON DELETE SET NULL
--   (migration 026) so that order history survives a template edit.
--
--   The admin DELETE path used to hard-delete ONLY the template when it had no
--   orders. Because of ON DELETE SET NULL, every concrete instance of that
--   template was left behind with `template_id = NULL` and `is_active = true`.
--   Those orphaned-but-active instances kept being returned by every slot query
--   (all of which filter on `is_active = true`), so a "deleted" slot kept
--   appearing and survived refresh / reopen / logout.
--
--   The backend DELETE route is now fixed to remove/deactivate the instances in
--   the same operation, so NEW deletions never create orphans. This migration
--   repairs instances that were already orphaned in production by the old bug.
--
-- SAFETY
--   - Only touches instances whose template no longer exists (template_id IS NULL).
--     Those are, by construction, the residue of a deleted template — a legitimate
--     instance always carries a template_id.
--   - Instances with NO orders are removed (this cascades their
--     partner_slot_registrations and restaurant_slot_availability rows).
--   - Instances WITH orders are only deactivated, never deleted, so the orders'
--     FK (orders.slot_instance_id) and immutable slot snapshot are preserved.
--   - Idempotent: safe to re-run; a second run finds nothing to repair.
--
-- RUN IN: Supabase SQL Editor -> paste and execute once.
-- ============================================================================

BEGIN;

-- 1 · Remove orphaned instances that have no orders. ON DELETE CASCADE on
--     partner_slot_registrations / restaurant_slot_availability cleans their
--     child rows automatically, so no partner keeps a dangling registration.
DELETE FROM slot_instances si
 WHERE si.template_id IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM orders o WHERE o.slot_instance_id = si.id
   );

-- 2 · Deactivate orphaned instances that DO have orders — hide them from every
--     live view while keeping the rows (and their order snapshots) for history.
UPDATE slot_instances si
   SET is_active = false, updated_at = NOW()
 WHERE si.template_id IS NULL
   AND si.is_active = true
   AND EXISTS (
     SELECT 1 FROM orders o WHERE o.slot_instance_id = si.id
   );

-- 3 · Realtime: make UPDATE/DELETE events on slot_instances carry the full row
--     (not just the primary key) so subscribed clients can react to a slot being
--     deactivated or removed. slot_instances was added to the supabase_realtime
--     publication in migration 026; this only widens the change payload.
ALTER TABLE slot_instances REPLICA IDENTITY FULL;

-- ────────────────────────────────────────────────────────────────────────────
-- VERIFICATION — expect 0 active orphaned instances after this runs.
-- ────────────────────────────────────────────────────────────────────────────
SELECT
  COUNT(*) FILTER (WHERE template_id IS NULL)                  AS orphaned_total,
  COUNT(*) FILTER (WHERE template_id IS NULL AND is_active)    AS orphaned_still_active
FROM slot_instances;

COMMIT;
