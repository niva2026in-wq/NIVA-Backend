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

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('hero_banners')
      .select('id, platform, image_url, title, description, button_text, redirect_link, display_order, start_date, end_date')
      .eq('platform', platform)
      .eq('is_active', true)
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: false });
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
