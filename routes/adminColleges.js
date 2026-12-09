/**
 * Admin College & Allocation Router — mounted at /api/admin/colleges
 *
 * Lets an admin manage colleges and allocate restaurants to one or more
 * colleges. All routes require the `admin` role (enforced at router level) and
 * use the service-role client (bypasses RLS). College names are stored here and
 * are NOT hardcoded anywhere in application logic.
 *
 * Endpoints:
 *   GET    /                         — all colleges + active restaurant counts
 *   POST   /                         — create a college { name, code? }
 *   PUT    /:id                      — edit a college { name?, code? }
 *   PATCH  /:id/status               — activate/deactivate { is_active }
 *   GET    /:id/restaurants          — restaurants allocated to a college
 *   GET    /restaurant/:restaurantId — colleges allocated to a restaurant
 *   GET    /allocations              — all restaurants with their colleges
 *                                      (?collegeId= to filter, ?q= to search)
 *   POST   /allocations              — allocate { restaurantId, collegeId }
 *   PUT    /allocations              — set full set { restaurantId, collegeIds[] }
 *   DELETE /allocations              — remove { restaurantId, collegeId }
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');
const alloc = require('../lib/collegeAllocation');

const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

const cleanName = (s) => (typeof s === 'string' ? s.trim() : '');
const cleanCode = (s) => (typeof s === 'string' && s.trim() ? s.trim().toUpperCase().slice(0, 16) : null);

// ─── GET / — all colleges with active restaurant counts ──────────────────────
router.get('/', async (req, res) => {
  try {
    const supabase = getSupabase();
    const colleges = await alloc.listColleges(supabase, { includeInactive: true });
    const counts = await alloc.getAllocationCountsByCollege(supabase);
    const data = colleges.map((c) => ({ ...c, restaurant_count: counts[c.id] || 0 }));
    return res.json({ success: true, colleges: data });
  } catch (e) {
    console.error('[AdminColleges] GET / error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load colleges' });
  }
});

// ─── POST / — DISABLED ───────────────────────────────────────────────────────
// NIVA runs a FIXED set of colleges (SRM University AP, VIT AP, Amrita
// University), seeded by migration 029. Admins allocate restaurants to these
// colleges and may activate/deactivate them, but may NOT create arbitrary new
// colleges. Creation is intentionally blocked at the backend (defence-in-depth;
// the Admin UI also hides the "add college" control).
router.post('/', async (req, res) => {
  return res.status(403).json({
    success: false,
    error: 'Forbidden',
    message: 'Creating new colleges is disabled. NIVA supports a fixed set of colleges; allocate restaurants to the existing ones instead.',
  });
});

// ─── PUT /:id — edit a college ───────────────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const update = { updated_at: new Date().toISOString() };
    if (req.body?.name !== undefined) {
      const name = cleanName(req.body.name);
      if (!name) return res.status(400).json({ success: false, message: 'College name cannot be empty' });
      if (name.length > 120) return res.status(400).json({ success: false, message: 'College name is too long' });
      update.name = name;
    }
    if (req.body?.code !== undefined) update.code = cleanCode(req.body.code);

    const supabase = getSupabase();

    if (update.name) {
      const { data: existing } = await supabase
        .from('colleges').select('id').ilike('name', update.name).neq('id', id).limit(1);
      if (existing && existing.length > 0) {
        return res.status(409).json({ success: false, message: 'Another college already uses this name' });
      }
    }

    const { data, error } = await supabase
      .from('colleges').update(update).eq('id', id)
      .select('id, name, code, is_active').single();
    if (error) {
      if (error.code === 'PGRST116') return res.status(404).json({ success: false, message: 'College not found' });
      if (error.code === '23505') return res.status(409).json({ success: false, message: 'Another college already uses this name' });
      throw error;
    }
    return res.json({ success: true, college: data });
  } catch (e) {
    console.error('[AdminColleges] PUT /:id error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to update college' });
  }
});

// ─── PATCH /:id/status — activate / deactivate ───────────────────────────────
// Deactivating a college hides it + its restaurants from customers and blocks
// new orders, but NEVER deletes or alters historical orders (orders keep their
// stored college_id/customer_college).
router.patch('/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    if (typeof req.body?.is_active !== 'boolean') {
      return res.status(400).json({ success: false, message: 'is_active (boolean) is required' });
    }
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('colleges')
      .update({ is_active: req.body.is_active, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('id, name, code, is_active')
      .single();
    if (error) {
      if (error.code === 'PGRST116') return res.status(404).json({ success: false, message: 'College not found' });
      throw error;
    }
    return res.json({ success: true, college: data });
  } catch (e) {
    console.error('[AdminColleges] PATCH /:id/status error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to update college status' });
  }
});

// ─── GET /:id/restaurants — restaurants allocated to a college ───────────────
router.get('/:id/restaurants', async (req, res) => {
  try {
    const supabase = getSupabase();
    const ids = await alloc.getRestaurantIdsForCollege(supabase, req.params.id);
    if (ids.size === 0) return res.json({ success: true, restaurants: [] });
    const { data, error } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location, is_active, restaurant_available, badge_url')
      .in('id', [...ids])
      .order('name');
    if (error) throw error;
    return res.json({ success: true, restaurants: data || [] });
  } catch (e) {
    console.error('[AdminColleges] GET /:id/restaurants error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load restaurants for college' });
  }
});

// ─── GET /restaurant/:restaurantId — colleges allocated to a restaurant ──────
router.get('/restaurant/:restaurantId', async (req, res) => {
  try {
    const supabase = getSupabase();
    const colleges = await alloc.getCollegesForRestaurant(supabase, req.params.restaurantId);
    return res.json({ success: true, colleges });
  } catch (e) {
    console.error('[AdminColleges] GET /restaurant/:id error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load restaurant colleges' });
  }
});

// ─── GET /allocations — all restaurants with their allocated colleges ────────
// Supports ?collegeId= (only restaurants allocated to that college) and
// ?q= (name/cuisine/location search). Powers the admin allocation matrix.
router.get('/allocations', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { collegeId, q } = req.query;

    let restQuery = supabase
      .from('restaurants')
      .select('id, name, cuisine, location, is_active, badge_url')
      .order('name');
    if (q && String(q).trim()) {
      const term = `%${String(q).trim()}%`;
      restQuery = restQuery.or(`name.ilike.${term},cuisine.ilike.${term},location.ilike.${term}`);
    }
    const { data: restaurants, error: restErr } = await restQuery;
    if (restErr) throw restErr;

    // All active allocations joined to active colleges, in one read.
    const { data: allocRows, error: allocErr } = await supabase
      .from('restaurant_colleges')
      .select('restaurant_id, college_id, is_active, colleges:college_id ( id, name, code, is_active )')
      .eq('is_active', true);
    if (allocErr) throw allocErr;

    const byRestaurant = {};
    for (const a of allocRows || []) {
      const col = a.colleges;
      if (!col || !col.is_active) continue;
      (byRestaurant[a.restaurant_id] ||= []).push({ college_id: col.id, name: col.name, code: col.code });
    }

    let data = (restaurants || []).map((r) => ({
      ...r,
      colleges: (byRestaurant[r.id] || []).sort((x, y) => x.name.localeCompare(y.name)),
    }));

    if (collegeId) {
      data = data.filter((r) => r.colleges.some((c) => c.college_id === collegeId));
    }

    return res.json({ success: true, restaurants: data });
  } catch (e) {
    console.error('[AdminColleges] GET /allocations error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to load allocations' });
  }
});

// ─── POST /allocations — allocate a restaurant to a college ──────────────────
router.post('/allocations', async (req, res) => {
  try {
    const { restaurantId, collegeId } = req.body || {};
    if (!restaurantId || !collegeId) {
      return res.status(400).json({ success: false, message: 'restaurantId and collegeId are required' });
    }
    const supabase = getSupabase();
    // Validate both exist (clear 404 instead of a FK error).
    const [{ data: r }, { data: c }] = await Promise.all([
      supabase.from('restaurants').select('id').eq('id', restaurantId).maybeSingle(),
      supabase.from('colleges').select('id, is_active').eq('id', collegeId).maybeSingle(),
    ]);
    if (!r) return res.status(404).json({ success: false, message: 'Restaurant not found' });
    if (!c) return res.status(404).json({ success: false, message: 'College not found' });
    if (!c.is_active) return res.status(400).json({ success: false, message: 'College is deactivated' });

    const row = await alloc.allocate(supabase, restaurantId, collegeId, req.user?.id || null);
    return res.status(201).json({ success: true, allocation: row });
  } catch (e) {
    console.error('[AdminColleges] POST /allocations error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to allocate restaurant' });
  }
});

// ─── PUT /allocations — set the full allocation set for a restaurant ─────────
router.put('/allocations', async (req, res) => {
  try {
    const { restaurantId, collegeIds } = req.body || {};
    if (!restaurantId || !Array.isArray(collegeIds)) {
      return res.status(400).json({ success: false, message: 'restaurantId and collegeIds[] are required' });
    }
    const supabase = getSupabase();
    const { data: r } = await supabase.from('restaurants').select('id').eq('id', restaurantId).maybeSingle();
    if (!r) return res.status(404).json({ success: false, message: 'Restaurant not found' });

    // Only allow active colleges to be allocated.
    if (collegeIds.length > 0) {
      const { data: cols } = await supabase
        .from('colleges').select('id, is_active').in('id', collegeIds);
      const activeIds = new Set((cols || []).filter((c) => c.is_active).map((c) => c.id));
      const invalid = collegeIds.filter((id) => !activeIds.has(id));
      if (invalid.length > 0) {
        return res.status(400).json({ success: false, message: 'One or more colleges are invalid or deactivated' });
      }
    }

    const result = await alloc.setAllocations(supabase, restaurantId, collegeIds, req.user?.id || null);
    const colleges = await alloc.getCollegesForRestaurant(supabase, restaurantId);
    return res.json({ success: true, collegeIds: result, colleges });
  } catch (e) {
    console.error('[AdminColleges] PUT /allocations error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to set allocations' });
  }
});

// ─── DELETE /allocations — remove a restaurant from a college (soft) ─────────
router.delete('/allocations', async (req, res) => {
  try {
    const { restaurantId, collegeId } = req.body || {};
    if (!restaurantId || !collegeId) {
      return res.status(400).json({ success: false, message: 'restaurantId and collegeId are required' });
    }
    const supabase = getSupabase();
    const removed = await alloc.deallocate(supabase, restaurantId, collegeId);
    return res.json({ success: true, removed });
  } catch (e) {
    console.error('[AdminColleges] DELETE /allocations error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to remove allocation' });
  }
});

module.exports = router;
