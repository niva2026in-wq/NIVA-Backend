/**
 * collegeAllocation.js — single source of truth for college ↔ restaurant
 * allocation reads/writes.
 *
 * Model (migration 029):
 *   colleges(id, name, code, is_active)
 *   restaurant_colleges(restaurant_id, college_id, is_active)  — many-to-many
 *
 * Rules enforced here (never trusted from the client):
 *   • "Allocated" means an ACTIVE row in restaurant_colleges whose college is
 *     also active. Only allocated restaurants are visible to a college's
 *     customers, and an order may only be placed for a college the restaurant
 *     is allocated to.
 *   • Removing an allocation is a SOFT deactivate (is_active = false) so the
 *     allocation history is retained and historical orders are never touched.
 *
 * Everything uses the service-role Supabase client passed in by the caller.
 */

/** Normalise a Supabase maybe-list response to an array. */
function rows(res) {
  if (res && res.error) throw res.error;
  return (res && res.data) || [];
}

/** True when an error means the is_open column doesn't exist (migration 032 not run). */
function isMissingOpenColumn(error) {
  if (!error) return false;
  const code = error.code || '';
  const msg = (error.message || '').toLowerCase();
  return code === '42703' || code === 'PGRST204' ||
    (msg.includes('is_open') && (msg.includes('does not exist') || msg.includes('could not find')));
}

/**
 * List colleges. By default only active colleges are returned.
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {{ includeInactive?: boolean }} [opts]
 */
async function listColleges(supabase, opts = {}) {
  let q = supabase.from('colleges').select('id, name, code, is_active').order('name');
  if (!opts.includeInactive) q = q.eq('is_active', true);
  return rows(await q);
}

/**
 * Map of collegeId -> count of ACTIVE restaurant allocations (allocations whose
 * college is active). Used by the admin "restaurants per college" view.
 */
async function getAllocationCountsByCollege(supabase) {
  const alloc = rows(
    await supabase.from('restaurant_colleges').select('college_id, is_active').eq('is_active', true)
  );
  const counts = {};
  for (const a of alloc) counts[a.college_id] = (counts[a.college_id] || 0) + 1;
  return counts;
}

/**
 * Active college allocations for ONE restaurant, joined to the college name.
 * Returns [{ college_id, name, code, is_active, is_open }] for active colleges.
 * `is_open` is the owner's per-college Open/Closed flag (true if migration 032
 * hasn't run yet). Resilient to the column being absent.
 */
async function getCollegesForRestaurant(supabase, restaurantId) {
  if (!restaurantId) return [];
  let alloc;
  const sel = (cols) => supabase
    .from('restaurant_colleges')
    .select(cols)
    .eq('restaurant_id', restaurantId)
    .eq('is_active', true);
  try {
    alloc = rows(await sel('college_id, is_active, is_open, colleges:college_id ( id, name, code, is_active )'));
  } catch (e) {
    if (!isMissingOpenColumn(e)) throw e;
    alloc = rows(await sel('college_id, is_active, colleges:college_id ( id, name, code, is_active )'));
  }
  return alloc
    .filter((a) => a.colleges && a.colleges.is_active)
    .map((a) => ({
      college_id: a.colleges.id,
      name: a.colleges.name,
      code: a.colleges.code,
      is_active: a.colleges.is_active,
      is_open: a.is_open !== false, // default OPEN when column/value absent
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Map of restaurant_id -> is_open for ACTIVE allocations to a college. Used by
 * the customer listing to flag closed restaurants. Resilient: when the column
 * is absent every allocated restaurant is reported open.
 */
async function getOpenStatusMapForCollege(supabase, collegeId) {
  const map = new Map();
  if (!collegeId) return map;
  const sel = (cols) => supabase
    .from('restaurant_colleges')
    .select(cols)
    .eq('college_id', collegeId)
    .eq('is_active', true);
  let data;
  try {
    data = rows(await sel('restaurant_id, is_open'));
  } catch (e) {
    if (!isMissingOpenColumn(e)) throw e;
    data = rows(await sel('restaurant_id'));
  }
  data.forEach((a) => map.set(a.restaurant_id, a.is_open !== false));
  return map;
}

/**
 * Authoritative "can this restaurant accept orders from this college right now"
 * check: active allocation + active college + owner has it open. Resilient to a
 * missing is_open column (then only allocation is required).
 */
async function isRestaurantOpenForCollege(supabase, restaurantId, collegeId) {
  if (!restaurantId || !collegeId) return false;
  if (!(await isRestaurantAllocatedToCollege(supabase, restaurantId, collegeId))) return false;
  try {
    const row = rows(
      await supabase
        .from('restaurant_colleges')
        .select('is_open')
        .eq('restaurant_id', restaurantId)
        .eq('college_id', collegeId)
        .eq('is_active', true)
        .limit(1)
    )[0];
    return !row || row.is_open !== false; // open by default
  } catch (e) {
    if (isMissingOpenColumn(e)) return true; // column not deployed yet → treat as open
    throw e;
  }
}

/**
 * Set the owner's Open/Closed status for ONE (restaurant, college). Only an
 * ACTIVE (admin-enabled) allocation can be toggled — a row disabled by admin
 * (is_active = false) is never updated, so the owner cannot reopen it.
 * Returns { updated: true, is_open } or null when there is no active allocation.
 * Throws a tagged error if migration 032 hasn't run.
 */
async function setOpenStatus(supabase, restaurantId, collegeId, isOpen) {
  if (!restaurantId || !collegeId) throw new Error('restaurantId and collegeId are required');
  const upd = await supabase
    .from('restaurant_colleges')
    .update({ is_open: isOpen === true, updated_at: new Date().toISOString() })
    .eq('restaurant_id', restaurantId)
    .eq('college_id', collegeId)
    .eq('is_active', true)
    .select('id, is_open');
  if (upd.error) {
    if (isMissingOpenColumn(upd.error)) {
      const err = new Error('is_open column missing (run migration 032)');
      err.code = 'OPEN_STATUS_NOT_ENABLED';
      throw err;
    }
    throw upd.error;
  }
  if (!upd.data || upd.data.length === 0) return null; // no active allocation (admin-disabled / not allocated)
  return { updated: true, is_open: upd.data[0].is_open };
}

/**
 * Active restaurant ids allocated to a college (college must be active).
 * Returns a Set of restaurant_id strings.
 */
async function getRestaurantIdsForCollege(supabase, collegeId) {
  if (!collegeId) return new Set();
  const college = rows(
    await supabase.from('colleges').select('id, is_active').eq('id', collegeId).limit(1)
  )[0];
  if (!college || !college.is_active) return new Set();
  const alloc = rows(
    await supabase
      .from('restaurant_colleges')
      .select('restaurant_id')
      .eq('college_id', collegeId)
      .eq('is_active', true)
  );
  return new Set(alloc.map((a) => a.restaurant_id));
}

/**
 * Authoritative allocation check used by order creation.
 * True only when an ACTIVE allocation exists AND the college is active.
 */
async function isRestaurantAllocatedToCollege(supabase, restaurantId, collegeId) {
  if (!restaurantId || !collegeId) return false;
  const college = rows(
    await supabase.from('colleges').select('id, is_active').eq('id', collegeId).limit(1)
  )[0];
  if (!college || !college.is_active) return false;
  const alloc = rows(
    await supabase
      .from('restaurant_colleges')
      .select('id')
      .eq('restaurant_id', restaurantId)
      .eq('college_id', collegeId)
      .eq('is_active', true)
      .limit(1)
  );
  return alloc.length > 0;
}

/**
 * Allocate a restaurant to a college (idempotent). Re-activates a previously
 * removed allocation. Returns the allocation row.
 */
async function allocate(supabase, restaurantId, collegeId, createdBy = null) {
  if (!restaurantId || !collegeId) throw new Error('restaurantId and collegeId are required');
  const existing = rows(
    await supabase
      .from('restaurant_colleges')
      .select('id, is_active')
      .eq('restaurant_id', restaurantId)
      .eq('college_id', collegeId)
      .limit(1)
  )[0];

  if (existing) {
    if (existing.is_active) return existing;
    const upd = await supabase
      .from('restaurant_colleges')
      .update({ is_active: true, updated_at: new Date().toISOString() })
      .eq('id', existing.id)
      .select('id, restaurant_id, college_id, is_active')
      .single();
    if (upd.error) throw upd.error;
    return upd.data;
  }

  const ins = await supabase
    .from('restaurant_colleges')
    .insert([{ restaurant_id: restaurantId, college_id: collegeId, is_active: true, created_by: createdBy }])
    .select('id, restaurant_id, college_id, is_active')
    .single();
  if (ins.error) throw ins.error;
  return ins.data;
}

/**
 * Remove a restaurant from a college — SOFT deactivate so history is retained.
 * No-op (returns false) if there was no active allocation.
 */
async function deallocate(supabase, restaurantId, collegeId) {
  if (!restaurantId || !collegeId) throw new Error('restaurantId and collegeId are required');
  const upd = await supabase
    .from('restaurant_colleges')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq('restaurant_id', restaurantId)
    .eq('college_id', collegeId)
    .eq('is_active', true)
    .select('id');
  if (upd.error) throw upd.error;
  return (upd.data || []).length > 0;
}

/**
 * Replace the full set of ACTIVE allocations for a restaurant with `collegeIds`.
 * Allocations not in the list are soft-deactivated; new ones are added/
 * reactivated. Returns the resulting active college id list.
 */
async function setAllocations(supabase, restaurantId, collegeIds, createdBy = null) {
  const target = Array.from(new Set((collegeIds || []).filter(Boolean)));
  const current = rows(
    await supabase
      .from('restaurant_colleges')
      .select('college_id, is_active')
      .eq('restaurant_id', restaurantId)
  );
  const currentActive = new Set(current.filter((c) => c.is_active).map((c) => c.college_id));
  const targetSet = new Set(target);

  const toAdd = target.filter((id) => !currentActive.has(id));
  const toRemove = [...currentActive].filter((id) => !targetSet.has(id));

  for (const id of toAdd) await allocate(supabase, restaurantId, id, createdBy);
  for (const id of toRemove) await deallocate(supabase, restaurantId, id);

  return target;
}

module.exports = {
  listColleges,
  getAllocationCountsByCollege,
  getCollegesForRestaurant,
  getRestaurantIdsForCollege,
  getOpenStatusMapForCollege,
  isRestaurantAllocatedToCollege,
  isRestaurantOpenForCollege,
  setOpenStatus,
  allocate,
  deallocate,
  setAllocations,
};
