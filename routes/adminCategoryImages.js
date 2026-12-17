/**
 * Admin Category Images Router — mounted at /api/admin/category-images
 *
 * Backend for the Admin "Home Category Images" page
 * (NIVA-Frontend/src/pages/AdminCategoryImages.js). Previously the page called
 * these endpoints but no backend route existed, so every GET/PUT/DELETE 404'd
 * and admins could not manage the "What's on your mind?" category images.
 *
 * Categories are NOT a separate catalog — they come from the free-text
 * `menu_items.category` column. This router enumerates the distinct categories
 * that currently exist in menus and merges them with the admin annotations in
 * `home_category_images` (migration 039). The customer app reads the same table
 * (active rows) to render the Home category row.
 *
 * Admin-only. Writes go through the service-role client (bypasses RLS).
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

/** Same normalization the customer app uses (nivaApi getCategories): trim + lowercase. */
const normalize = (s) => String(s || '').trim().toLowerCase();

// ─── GET / — distinct menu categories merged with admin image config ─────────
router.get('/', async (req, res) => {
  try {
    const supabase = getSupabase();

    // Distinct categories from active menu items (free-text menu_items.category).
    const { data: items, error: itemsErr } = await supabase
      .from('menu_items')
      .select('category')
      .eq('is_active', true)
      .not('category', 'is', null)
      .limit(5000);
    if (itemsErr) throw itemsErr;

    // Count items per category and remember the original-casing display name.
    const counts = new Map();   // norm -> count
    const display = new Map();  // norm -> original category name (first seen)
    for (const row of items || []) {
      const raw = typeof row.category === 'string' ? row.category.trim() : '';
      if (!raw) continue;
      const norm = normalize(raw);
      counts.set(norm, (counts.get(norm) || 0) + 1);
      if (!display.has(norm)) display.set(norm, raw);
    }

    // Admin annotations.
    const { data: configs, error: cfgErr } = await supabase
      .from('home_category_images')
      .select('normalized_name, category_name, image_url, display_order, is_active');
    if (cfgErr) throw cfgErr;

    const cfgByNorm = new Map((configs || []).map((c) => [c.normalized_name, c]));

    // Union of menu categories + any configured categories that no longer have
    // menu items (so an admin can still remove a stale entry).
    const allNorms = new Set([...counts.keys(), ...cfgByNorm.keys()]);

    const categories = [...allNorms].map((norm) => {
      const cfg = cfgByNorm.get(norm) || null;
      return {
        normalized_name: norm,
        category_name: cfg?.category_name || display.get(norm) || norm,
        item_count: counts.get(norm) || 0,
        configured: !!cfg,
        image_url: cfg?.image_url || '',
        display_order: cfg?.display_order ?? 0,
        is_active: cfg ? cfg.is_active !== false : false,
      };
    });

    // Admin-ordered first (by display_order), then most items first, then name.
    categories.sort((a, b) => {
      if (a.display_order !== b.display_order) return a.display_order - b.display_order;
      if (b.item_count !== a.item_count) return b.item_count - a.item_count;
      return a.category_name.localeCompare(b.category_name);
    });

    return res.json({ success: true, categories });
  } catch (err) {
    console.error('[ADMIN-CATEGORY-IMAGES] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load categories.' });
  }
});

// ─── PUT /:normalizedName — upsert an admin annotation for a category ────────
router.put('/:normalizedName', async (req, res) => {
  try {
    const supabase = getSupabase();
    const norm = normalize(req.params.normalizedName);
    if (!norm) {
      return res.status(400).json({ success: false, message: 'A category name is required.' });
    }

    const b = req.body || {};
    const categoryName = (b.category_name && String(b.category_name).trim()) || norm;
    const imageUrl = b.image_url && String(b.image_url).trim() ? String(b.image_url).trim() : null;
    const displayOrder = Number.isFinite(Number(b.display_order)) ? parseInt(b.display_order, 10) : 0;
    const isActive = b.is_active === true;

    // Upsert on the UNIQUE normalized_name (migration 039). image_key is left
    // untouched here — it is managed by the R2 upload/delete flow on the client.
    const { data, error } = await supabase
      .from('home_category_images')
      .upsert(
        {
          category_name: categoryName,
          normalized_name: norm,
          image_url: imageUrl,
          display_order: displayOrder,
          is_active: isActive,
        },
        { onConflict: 'normalized_name' }
      )
      .select()
      .single();

    if (error) {
      console.error('[ADMIN-CATEGORY-IMAGES] PUT error:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to save category.' });
    }
    return res.json({ success: true, category: data });
  } catch (err) {
    console.error('[ADMIN-CATEGORY-IMAGES] PUT /:normalizedName error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to save category.' });
  }
});

// ─── DELETE /:normalizedName — remove the admin annotation (menu unaffected) ──
router.delete('/:normalizedName', async (req, res) => {
  try {
    const supabase = getSupabase();
    const norm = normalize(req.params.normalizedName);
    if (!norm) {
      return res.status(400).json({ success: false, message: 'A category name is required.' });
    }

    const { error } = await supabase
      .from('home_category_images')
      .delete()
      .eq('normalized_name', norm);

    if (error) {
      console.error('[ADMIN-CATEGORY-IMAGES] DELETE error:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to delete category.' });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[ADMIN-CATEGORY-IMAGES] DELETE /:normalizedName error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to delete category.' });
  }
});

module.exports = router;
