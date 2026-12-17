/**
 * Admin Hero Banner Router — mounted at /api/admin/hero-banners
 *
 * Banner management, admin-only. Banners are managed independently per platform
 * ('foods' | 'deliveries'). Images are uploaded directly to R2 via the existing
 * /api/upload presigned-URL flow (folder 'banners'); this router stores only the
 * resulting public URL + object key and the banner metadata.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

router.use(authenticateToken, requireRole('admin'));

const PLATFORMS = ['foods', 'deliveries'];

/** Map the camelCase admin payload to banner columns (only provided keys). */
function buildBannerPayload(b, { isCreate }) {
  const payload = {};
  const set = (k, v) => { if (v !== undefined) payload[k] = v; };
  if (b.platform !== undefined) set('platform', b.platform);
  if (b.imageUrl !== undefined) set('image_url', b.imageUrl);
  if (b.imageKey !== undefined) set('image_key', b.imageKey || null);
  if (b.title !== undefined) set('title', b.title || null);
  if (b.description !== undefined) set('description', b.description || null);
  if (b.buttonText !== undefined) set('button_text', b.buttonText || null);
  if (b.redirectLink !== undefined) set('redirect_link', b.redirectLink || null);
  if (b.displayOrder !== undefined) set('display_order', parseInt(b.displayOrder, 10) || 0);
  if (typeof b.isActive === 'boolean') set('is_active', b.isActive);
  if (b.startDate !== undefined) set('start_date', b.startDate || null);
  if (b.endDate !== undefined) set('end_date', b.endDate || null);
  // College targeting (migration 040): collegeId '' / 'all' / null → NULL (all
  // colleges); a specific UUID → that college only.
  if (b.collegeId !== undefined) {
    const cid = b.collegeId && b.collegeId !== 'all' ? String(b.collegeId) : null;
    set('college_id', cid);
  }
  if (isCreate && payload.is_active === undefined) payload.is_active = true;
  if (isCreate && payload.display_order === undefined) payload.display_order = 0;
  return payload;
}

// ─── GET /?platform=foods — list all banners for a platform ─────────────────
router.get('/', async (req, res) => {
  try {
    const supabase = getSupabase();
    const platform = String(req.query.platform || '').toLowerCase();
    let query = supabase
      .from('hero_banners')
      .select('*')
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: false });
    if (platform) {
      if (!PLATFORMS.includes(platform)) {
        return res.status(400).json({ success: false, message: "platform must be 'foods' or 'deliveries'." });
      }
      query = query.eq('platform', platform);
    }
    const { data, error } = await query;
    if (error) throw error;
    return res.json({ success: true, banners: data || [] });
  } catch (err) {
    console.error('[ADMIN-HERO] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load banners.' });
  }
});

// ─── POST / — create a banner ───────────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const supabase = getSupabase();
    const b = req.body || {};
    if (!PLATFORMS.includes(b.platform)) {
      return res.status(400).json({ success: false, message: "platform must be 'foods' or 'deliveries'." });
    }
    if (!b.imageUrl || !String(b.imageUrl).trim()) {
      return res.status(400).json({ success: false, message: 'A banner image is required.' });
    }
    if (b.endDate && b.startDate && new Date(b.endDate).getTime() <= new Date(b.startDate).getTime()) {
      return res.status(400).json({ success: false, message: 'End date must be after the start date.' });
    }

    const payload = buildBannerPayload(b, { isCreate: true });
    const { data, error } = await supabase.from('hero_banners').insert([payload]).select().single();
    if (error) throw error;
    return res.json({ success: true, banner: data });
  } catch (err) {
    console.error('[ADMIN-HERO] POST / error:', err.message);
    return res.status(500).json({ success: false, message: err.message || 'Failed to create banner.' });
  }
});

// ─── PUT /:id — edit / toggle / reorder ─────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { id } = req.params;
    const b = req.body || {};
    if (b.platform !== undefined && !PLATFORMS.includes(b.platform)) {
      return res.status(400).json({ success: false, message: "platform must be 'foods' or 'deliveries'." });
    }
    if (b.endDate && b.startDate && new Date(b.endDate).getTime() <= new Date(b.startDate).getTime()) {
      return res.status(400).json({ success: false, message: 'End date must be after the start date.' });
    }
    const payload = buildBannerPayload(b, { isCreate: false });
    payload.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from('hero_banners').update(payload).eq('id', id).select().single();
    if (error) throw error;
    return res.json({ success: true, banner: data });
  } catch (err) {
    console.error('[ADMIN-HERO] PUT /:id error:', err.message);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update banner.' });
  }
});

// ─── PUT /reorder — bulk display-order update for one platform ──────────────
router.put('/reorder/bulk', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { order } = req.body || {}; // [{ id, displayOrder }]
    if (!Array.isArray(order)) {
      return res.status(400).json({ success: false, message: 'order must be an array of { id, displayOrder }.' });
    }
    // Check EVERY update's result — supabase-js resolves (does not reject) on a
    // query error, so an unchecked Promise.all would report success even when
    // some/all reorders failed.
    const results = await Promise.all(order.map(({ id, displayOrder }) =>
      supabase.from('hero_banners')
        .update({ display_order: parseInt(displayOrder, 10) || 0, updated_at: new Date().toISOString() })
        .eq('id', id)
    ));
    const failed = results.find((r) => r && r.error);
    if (failed) throw failed.error;
    return res.json({ success: true });
  } catch (err) {
    console.error('[ADMIN-HERO] PUT /reorder error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to reorder banners.' });
  }
});

// ─── DELETE /:id — remove a banner ──────────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { id } = req.params;
    const { error } = await supabase.from('hero_banners').delete().eq('id', id);
    if (error) throw error;
    // R2 object cleanup is best-effort via the existing /api/upload/delete-object
    // endpoint from the client; an orphaned image is acceptable over a failed delete.
    return res.json({ success: true });
  } catch (err) {
    console.error('[ADMIN-HERO] DELETE /:id error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to delete banner.' });
  }
});

module.exports = router;
