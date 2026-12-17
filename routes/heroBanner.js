/**
 * Public Hero Banner Router — mounted at /api/hero-banners
 *
 * Unauthenticated read surface for the customer website. Returns only ACTIVE,
 * in-schedule banners for the requested platform ('foods' | 'deliveries'), so
 * admin changes appear on the site immediately with no code deploy. The two
 * platforms are never mixed. Served via the service-role client.
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');

const router = express.Router();

const PLATFORMS = ['foods', 'deliveries'];

/** GET /api/hero-banners?platform=foods|deliveries */
router.get('/', async (req, res) => {
  try {
    const platform = String(req.query.platform || '').toLowerCase();
    if (!PLATFORMS.includes(platform)) {
      return res.status(400).json({ success: false, message: "platform must be 'foods' or 'deliveries'." });
    }

    // College targeting (migration 040): a banner with college_id = NULL is shown
    // to EVERY college; a banner with a specific college_id is shown ONLY to that
    // college. Validate the id as a UUID before using it in a `.or()` filter
    // string so it can never inject PostgREST filter syntax.
    const rawCollege = req.query.collegeId ? String(req.query.collegeId).trim() : '';
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const collegeId = UUID_RE.test(rawCollege) ? rawCollege : null;

    const supabase = getSupabase();
    let query = supabase
      .from('hero_banners')
      .select('id, platform, image_url, title, description, button_text, redirect_link, display_order, start_date, end_date, college_id')
      .eq('platform', platform)
      .eq('is_active', true);
    // With a known college → global + that college. Without one → global only,
    // so a college-specific banner never leaks to an unknown-college client.
    query = collegeId
      ? query.or(`college_id.is.null,college_id.eq.${collegeId}`)
      : query.is('college_id', null);
    query = query.order('display_order', { ascending: true }).order('created_at', { ascending: false });
    const { data, error } = await query;
    if (error) throw error;

    // Enforce the optional schedule window in app code (NULL = always in-window).
    const now = Date.now();
    const banners = (data || []).filter((b) => {
      const startOk = !b.start_date || new Date(b.start_date).getTime() <= now;
      const endOk = !b.end_date || new Date(b.end_date).getTime() >= now;
      return startOk && endOk;
    });

    return res.json({ success: true, banners });
  } catch (err) {
    console.error('[HERO] GET / error:', err.message);
    // Fail soft: the customer site shows its graceful fallback on an empty list.
    return res.json({ success: true, banners: [] });
  }
});

module.exports = router;
