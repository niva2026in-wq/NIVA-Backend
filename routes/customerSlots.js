/**
 * Customer Slot Availability Router (public)
 *
 * Mounted at /api/slots
 * Powers the customer "Scheduled Delivery first, Available Now second" UI and is
 * the single source of truth the client must trust. Availability is RECOMPUTED
 * here and again at order creation — the frontend is never trusted alone.
 *
 * Scheduled slots require REGISTERED + ONLINE eligible partners (per slot).
 * Available Now requires the restaurant to be open + an eligible ONLINE partner
 * (registration NOT required for immediate orders).
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const slotService = require('../lib/slotService');

const router = express.Router();

// ─── GET /api/slots?collegeId=&restaurantId=&days=7 ───────────────────────────
// Scheduled slots (active + not started) with per-type availability, plus the
// Available-Now status for the same restaurant/college.
router.get('/', async (req, res) => {
  try {
    const collegeId = slotService.resolveCollegeId(req.query.collegeId);
    const restaurantId = req.query.restaurantId || null;
    const days = Math.min(parseInt(req.query.days, 10) || 7, 14);
    const now = Date.now();

    const rows = await slotService.listSlotInstances({ collegeId, days, restaurantId, now });

    // Only show slots that are active AND have not started (cutoff rule). Expired
    // slots are never returned.
    const scheduled = rows
      .filter((r) => r.availability && slotService.isBookableNow({ startTs: r.startTs, now }))
      .map((r) => ({
        id: r.id,
        date: r.date,
        startTs: r.startTs,
        endTs: r.endTs,
        label: r.label,
        availability: {
          roomBoys: r.availability.roomBoys,
          roomGirls: r.availability.roomGirls,
          block: r.availability.block,
          normal: r.availability.normal,
        },
        bookable: r.availability.bookable,
        capacityRemaining: r.availability.capacityRemaining,
      }));

    const availableNow = await computeAvailableNow(collegeId, restaurantId);

    return res.json({
      success: true,
      collegeId,
      scheduled,
      anyScheduledBookable: scheduled.some((s) => s.bookable),
      availableNow,
    });
  } catch (err) {
    console.error('[CustomerSlots] GET / error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load slots' });
  }
});

// ─── GET /api/slots/available-now?collegeId=&restaurantId= ────────────────────
router.get('/available-now', async (req, res) => {
  try {
    const collegeId = slotService.resolveCollegeId(req.query.collegeId);
    const restaurantId = req.query.restaurantId || null;
    const availableNow = await computeAvailableNow(collegeId, restaurantId);
    return res.json({ success: true, ...availableNow });
  } catch (err) {
    console.error('[CustomerSlots] GET /available-now error:', err.message);
    return res.json({ success: true, restaurantOpen: false, roomBoys: false, roomGirls: false, block: false, normal: false });
  }
});

/**
 * Available Now availability for a college/restaurant.
 *   restaurantOpen : restaurant is_active && restaurant_available (true if no restaurant specified)
 *   roomBoys       : ≥1 online active MALE partner in the college
 *   roomGirls      : ≥1 online active FEMALE partner in the college
 *   block          : ≥1 online active partner (any gender) in the college
 *   normal         : restaurantOpen (normal delivery is restaurant-driven)
 */
async function computeAvailableNow(collegeId, restaurantId) {
  const supabase = getSupabase();

  // Restaurant open?
  let restaurantOpen = true;
  if (restaurantId) {
    const { data: rest } = await supabase
      .from('restaurants').select('is_active, restaurant_available').eq('id', restaurantId).single();
    restaurantOpen = !!rest && rest.is_active !== false && rest.restaurant_available !== false;
  }

  // Eligible ONLINE partners in this college (available-now does NOT require registration).
  const { data: partners } = await supabase
    .from('partners')
    .select('gender')
    .eq('active', true)
    .eq('is_online', true)
    .eq('college_id', collegeId);

  let male = 0, female = 0;
  (partners || []).forEach((p) => {
    if (p.gender === 'male') male += 1; else if (p.gender === 'female') female += 1;
  });
  const anyOnline = (partners || []).length > 0;

  return {
    restaurantOpen,
    roomBoys: restaurantOpen && male > 0,
    roomGirls: restaurantOpen && female > 0,
    block: restaurantOpen && anyOnline,
    normal: restaurantOpen,
  };
}

module.exports = router;
module.exports.computeAvailableNow = computeAvailableNow;
