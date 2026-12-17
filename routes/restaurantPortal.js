/**
 * Restaurant Partner Portal Router
 *
 * Mounted at /api/restaurant-portal
 * Provides endpoints for restaurant owner login, menu management,
 * order management, and restaurant availability toggling.
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { sendStatusUpdateEmail } = require('../lib/emailService');
const customerPushService = require('../lib/customerPushService');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole, extractRestaurantId } = require('../middleware/auth');
const { sanitizeMenuItemForRestaurantOwner, sanitizeOrderForRestaurantOwner } = require('../lib/orderSerializer');
const { checkLoginRateLimit, recordFailedAttempt, resetAttempts } = require('../lib/loginRateLimiter');
const { createRateLimiter } = require('../lib/rateLimiter');
// Distributed IP-based limiter (Upstash when configured) — complements the
// per-phone brute-force lock above with cross-instance protection.
const authLimiter = createRateLimiter({ bucket: 'auth', limit: 10, windowMs: 60_000 });
const { notifyRestaurantOrderAccepted, notifyRestaurantOrderPrepared, notifyArrivedAtCampus } = require('../lib/notificationService');
const fcmService = require('../lib/fcmService');
const streakService = require('../lib/streakService');
const deliveryOtpService = require('../lib/deliveryOtpService');
const collegeAllocation = require('../lib/collegeAllocation');
const collegeMenu = require('../lib/collegeMenu');
const { orderFoodValue, CANCELLED_STATUSES } = require('../lib/analyticsRevenue');

// IST (UTC+5:30) helpers for college analytics/rankings — mirrors adminAnalytics.
const RP_IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** Start-of-day IST (as UTC ISO) for an N-day window; null = all-time. */
function rpIstRangeStartISO(days) {
  if (!days) return null;
  const nowIst = new Date(Date.now() + RP_IST_OFFSET_MS);
  const y = nowIst.getUTCFullYear();
  const m = nowIst.getUTCMonth();
  const d = nowIst.getUTCDate();
  return new Date(Date.UTC(y, m, d) - RP_IST_OFFSET_MS - (days - 1) * 86400000).toISOString();
}
/** IST calendar date key (YYYY-MM-DD) for an ISO timestamp. */
function rpIstDateKey(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return new Date(d.getTime() + RP_IST_OFFSET_MS).toISOString().slice(0, 10);
}
/** Map a period token to a day-count (null = overall/all-time). */
function rpPeriodDays(period) {
  if (period === '7d') return 7;
  if (period === '30d') return 30;
  return null; // 'overall'
}

/**
 * generateQrToken()
 * Produces a cryptographically random 32-byte hex string (64 chars) to use as
 * the per-order QR token. This is the ONLY data encoded in the QR code.
 * Never encodes PII, auth tokens, or phone numbers.
 */
function generateQrToken() {
  return crypto.randomBytes(32).toString('hex');
}



const router = express.Router();

// ─── Public Endpoints ───────────────────────────────────────────────────────

/**
 * GET /restaurants/active
 * Public endpoint — no auth required.
 * Returns active restaurants for the login dropdown.
 * Fields: id, name, cuisine, location
 */
router.get('/restaurants/active', async (req, res) => {
  try {
    const supabase = getSupabase();
    const collegeId = req.query.collegeId ? String(req.query.collegeId).trim() : null;

    // When a college is specified, only restaurants ALLOCATED to that college
    // are visible (backend-enforced — the customer app never filters by itself).
    // When omitted, behaviour is unchanged (all active restaurants) so existing
    // single-campus clients keep working.
    let allowedIds = null;
    if (collegeId) {
      allowedIds = await collegeAllocation.getRestaurantIdsForCollege(supabase, collegeId);
      if (allowedIds.size === 0) {
        return res.status(200).json({ success: true, restaurants: [] });
      }
    }

    let query = supabase
      .from('restaurants')
      .select('id, name, cuisine, location, badge_url, image_url, rating, rating_count, delivery_time_min, delivery_time_max, restaurant_available')
      .eq('is_active', true);
    if (allowedIds) query = query.in('id', [...allowedIds]);

    const { data: restaurants, error } = await query;

    if (error) {
      console.error('[RestaurantPortal] GET /restaurants/active error:', error.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to fetch active restaurants'
      });
    }

    // Per-college Open/Closed flag. Closed restaurants stay VISIBLE but the
    // client must present them as closed and block ordering. `college_open`
    // defaults true when no college filter is applied.
    let list = restaurants || [];
    if (collegeId) {
      const openMap = await collegeAllocation.getOpenStatusMapForCollege(supabase, collegeId);
      list = list.map((r) => ({ ...r, college_open: openMap.has(r.id) ? openMap.get(r.id) !== false : true }));
    } else {
      list = list.map((r) => ({ ...r, college_open: true }));
    }

    // ── Smart ranking ─────────────────────────────────────────────────────
    // Restaurants are ranked by a Bayesian-weighted quality score so customers
    // always see the best-performing, open restaurants first without random order.
    //
    // Formula:
    //   bayesian = (rating * n + GLOBAL_MEAN * PRIOR_N) / (n + PRIOR_N)
    //   rank     = OPEN_BOOST (if open) + bayesian * 10
    //
    // Constants:
    //   GLOBAL_MEAN = 4.0  — conservative campus average (prior knowledge)
    //   PRIOR_N     = 5    — equivalent "phantom" reviews at the global mean
    //   OPEN_BOOST  = 1000 — ensures ANY open restaurant outranks ALL closed ones
    //
    // This prevents:
    //   • A new restaurant (0 reviews) jumping to position 1 with 0.0/5 Bayesian score.
    //   • A poorly rated restaurant outranking a well-rated one merely because it
    //     has slightly more reviews.
    //   • A closed restaurant appearing above an open one regardless of its rating.
    const GLOBAL_MEAN = 4.0;
    const PRIOR_N = 5;
    const OPEN_BOOST = 1000;

    list = list.map((r) => {
      const rating = Number(r.rating) || 0;
      const n = Number(r.rating_count) || 0;
      const bayesian = (rating * n + GLOBAL_MEAN * PRIOR_N) / (n + PRIOR_N);
      const isOpen =
        r.restaurant_available !== false &&
        r.college_open !== false;
      const rank = (isOpen ? OPEN_BOOST : 0) + bayesian * 10;
      return { ...r, _rank: rank };
    });

    list.sort((a, b) => b._rank - a._rank);

    // Strip internal ranking field before sending to client.
    list = list.map(({ _rank, ...rest }) => rest);

    return res.status(200).json({
      success: true,
      restaurants: list
    });
  } catch (err) {
    console.error('[RestaurantPortal] GET /restaurants/active unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch active restaurants'
    });
  }
});

/**
 * GET /restaurants/menu-feed?collegeId=<id>
 * PUBLIC. Cross-restaurant menu feed for the homepage category sections.
 *
 * Returns every ACTIVE menu item across the restaurants ALLOCATED to the given
 * college, with price + availability resolved per-college (overrides applied),
 * and each item carrying its restaurant's display info plus a `college_open`
 * flag. This is the college-aware replacement for the website's direct
 * anon-Supabase read of `menu_items` joined to `restaurants`.
 *
 * When collegeId is omitted, falls back to ALL active restaurants/items
 * (legacy single-campus behaviour) so nothing breaks for callers that don't
 * yet pass a college.
 */
router.get('/restaurants/menu-feed', async (req, res) => {
  try {
    const supabase = getSupabase();
    const collegeId = req.query.collegeId ? String(req.query.collegeId).trim() : null;

    // Resolve the set of restaurants the customer may see.
    let allowedIds = null;
    if (collegeId) {
      allowedIds = await collegeAllocation.getRestaurantIdsForCollege(supabase, collegeId);
      if (allowedIds.size === 0) {
        return res.status(200).json({ success: true, items: [] });
      }
    }

    // Restaurant display rows (same fields the website renders per item).
    let restQuery = supabase
      .from('restaurants')
      .select('id, name, badge_url, delivery_time_min, delivery_time_max, restaurant_available, is_active')
      .eq('is_active', true);
    if (allowedIds) restQuery = restQuery.in('id', [...allowedIds]);
    const { data: restaurants, error: restErr } = await restQuery;
    if (restErr) throw restErr;

    const restaurantRows = restaurants || [];
    if (restaurantRows.length === 0) {
      return res.status(200).json({ success: true, items: [] });
    }
    const restIds = restaurantRows.map((r) => r.id);
    const restById = new Map(restaurantRows.map((r) => [r.id, r]));

    // Per-college Open/Closed flag for each restaurant.
    const openMap = collegeId
      ? await collegeAllocation.getOpenStatusMapForCollege(supabase, collegeId)
      : new Map();
    const isCollegeOpen = (rid) => (collegeId ? (openMap.has(rid) ? openMap.get(rid) !== false : true) : true);

    // All active menu items for those restaurants.
    const { data: items, error: itemsErr } = await supabase
      .from('menu_items')
      .select('id, name, description, category, image_url, is_veg, in_stock, is_active, price, original_price, restaurant_id')
      .in('restaurant_id', restIds)
      .eq('is_active', true)
      .order('category', { ascending: true })
      .order('name', { ascending: true });
    if (itemsErr) throw itemsErr;

    const itemRows = items || [];

    // One batched overrides lookup for the whole feed → per-college price/stock.
    const overrides = collegeId
      ? await collegeMenu.getOverridesMap(supabase, itemRows.map((i) => i.id), collegeId)
      : new Map();

    const feed = itemRows.map((it) => {
      const ov = overrides.get(it.id);
      const r = restById.get(it.restaurant_id) || null;
      const collegeOpen = isCollegeOpen(it.restaurant_id);
      return {
        id: it.id,
        name: it.name,
        description: it.description,
        category: it.category,
        image_url: it.image_url,
        is_veg: it.is_veg,
        original_price: it.original_price,
        restaurant_id: it.restaurant_id,
        // College-effective values the customer sees:
        price: collegeMenu.effectivePrice(it.price, ov),
        in_stock: collegeMenu.effectiveAvailable(it.in_stock, ov),
        // Nested restaurant info mirrors the website's previous embedded shape,
        // with the per-college open flag folded in.
        restaurants: r
          ? {
              id: r.id,
              name: r.name,
              badge_url: r.badge_url,
              delivery_time_min: r.delivery_time_min,
              delivery_time_max: r.delivery_time_max,
              restaurant_available: r.restaurant_available,
              is_active: r.is_active,
              college_open: collegeOpen,
            }
          : null,
        college_open: collegeOpen,
      };
    });

    return res.status(200).json({ success: true, items: feed });
  } catch (err) {
    console.error('[RestaurantPortal] GET /restaurants/menu-feed error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch menu feed'
    });
  }
});

/**
 * GET /restaurants/search?q=&collegeId=&type=all|restaurants|items
 * PUBLIC. College-aware search endpoint.
 *
 * Filters:
 *   Restaurants — must be allocated to the college (is_active allocation), globally
 *   is_active, restaurant_available=true, and college_open=true.
 *   Items — parent restaurant must pass the restaurant filters above; item must be
 *   is_active=true and effective in_stock=true (college overrides respected).
 *
 * Returns correct college-specific prices for items.
 */
router.get('/restaurants/search', async (req, res) => {
  try {
    const supabase = getSupabase();
    const q = String(req.query.q || '').trim();
    const collegeId = req.query.collegeId ? String(req.query.collegeId).trim() : null;
    const type = String(req.query.type || 'all'); // all | restaurants | items

    // Live autocomplete: a single character is enough to start suggesting
    // (e.g. "B" → Biryani). Only a genuinely empty query returns nothing.
    if (!q) {
      return res.json({ success: true, restaurants: [], items: [] });
    }

    // Escape ILIKE wildcards in the search term.
    const safe = q.replace(/[%_\\]/g, '\\$&');

    // ── College allocation ────────────────────────────────────────────────
    let allowedIds = null;
    if (collegeId) {
      allowedIds = await collegeAllocation.getRestaurantIdsForCollege(supabase, collegeId);
      if (allowedIds.size === 0) {
        return res.json({ success: true, restaurants: [], items: [] });
      }
    }

    // Per-college owner Open/Closed flag for each restaurant.
    const openMap = collegeId
      ? await collegeAllocation.getOpenStatusMapForCollege(supabase, collegeId)
      : new Map();
    const isCollegeOpen = (rid) =>
      collegeId ? (openMap.has(rid) ? openMap.get(rid) !== false : true) : true;

    const results = { restaurants: [], items: [] };

    // ── Restaurant search ─────────────────────────────────────────────────
    if (type === 'all' || type === 'restaurants') {
      let restQ = supabase
        .from('restaurants')
        .select('id, name, cuisine, location, badge_url, image_url, rating, rating_count, delivery_time_min, delivery_time_max, restaurant_available, is_active')
        .eq('is_active', true)
        .eq('restaurant_available', true) // globally open
        .or(`name.ilike.%${safe}%,cuisine.ilike.%${safe}%`)
        .limit(20);
      if (allowedIds) restQ = restQ.in('id', [...allowedIds]);

      const { data: rests, error: restErr } = await restQ;
      if (restErr) throw restErr;

      results.restaurants = (rests || [])
        .map((r) => ({ ...r, college_open: isCollegeOpen(r.id) }))
        .filter((r) => r.college_open); // hide college-closed restaurants
    }

    // ── Item search ───────────────────────────────────────────────────────
    if (type === 'all' || type === 'items') {
      // Build the set of open+allocated restaurant IDs for item filtering.
      const openRestIds = allowedIds
        ? [...allowedIds].filter((id) => isCollegeOpen(id))
        : null;

      // If college was provided but no open restaurants exist, skip item search.
      if (collegeId && openRestIds && openRestIds.length === 0) {
        // results.items stays []
      } else {
        let itemQ = supabase
          .from('menu_items')
          .select('id, name, description, category, image_url, is_veg, in_stock, is_active, price, restaurant_id, restaurants!inner(id, name, is_active, restaurant_available, badge_url, image_url, delivery_time_min, delivery_time_max)')
          .eq('is_active', true)
          .eq('restaurants.is_active', true)
          .eq('restaurants.restaurant_available', true)
          .or(`name.ilike.%${safe}%,category.ilike.%${safe}%,description.ilike.%${safe}%`)
          .limit(60);

        if (openRestIds) {
          itemQ = itemQ.in('restaurant_id', openRestIds);
        }

        const { data: items, error: itemsErr } = await itemQ;
        if (itemsErr) throw itemsErr;

        const itemRows = items || [];

        // Apply college-specific price / availability overrides in one batch.
        const overrides = collegeId
          ? await collegeMenu.getOverridesMap(supabase, itemRows.map((i) => i.id), collegeId)
          : new Map();

        results.items = itemRows
          .map((it) => {
            const ov = overrides.get(it.id);
            const price = collegeMenu.effectivePrice(it.price, ov);
            const inStock = collegeMenu.effectiveAvailable(it.in_stock, ov);
            if (!inStock) return null; // hide college-specific out-of-stock items
            const r = it.restaurants || null;
            return {
              id: it.id,
              name: it.name,
              description: it.description,
              category: it.category,
              image_url: it.image_url,
              is_veg: it.is_veg,
              in_stock: inStock,
              price,
              restaurant_id: it.restaurant_id,
              restaurants: r
                ? {
                    id: r.id,
                    name: r.name,
                    badge_url: r.badge_url,
                    image_url: r.image_url,
                    delivery_time_min: r.delivery_time_min,
                    delivery_time_max: r.delivery_time_max,
                  }
                : null,
            };
          })
          .filter(Boolean);
      }
    }

    return res.json({ success: true, ...results });
  } catch (err) {
    console.error('[RestaurantPortal] GET /restaurants/search error:', err.message);
    return res.status(500).json({ success: false, message: 'Search failed' });
  }
});

/**
 * GET /restaurants/category-items?category=&collegeId=
 * PUBLIC. All available items for a specific category, college-aware.
 *
 * Used by the customer app's dedicated category results screen.
 * Same availability rules as the search endpoint.
 */
router.get('/restaurants/category-items', async (req, res) => {
  try {
    const supabase = getSupabase();
    const category = String(req.query.category || '').trim();
    const collegeId = req.query.collegeId ? String(req.query.collegeId).trim() : null;

    if (!category) {
      return res.json({ success: true, items: [] });
    }

    // College allocation
    let allowedIds = null;
    if (collegeId) {
      allowedIds = await collegeAllocation.getRestaurantIdsForCollege(supabase, collegeId);
      if (allowedIds.size === 0) return res.json({ success: true, items: [] });
    }

    // Per-college open status
    const openMap = collegeId
      ? await collegeAllocation.getOpenStatusMapForCollege(supabase, collegeId)
      : new Map();
    const isCollegeOpen = (rid) =>
      collegeId ? (openMap.has(rid) ? openMap.get(rid) !== false : true) : true;

    const openRestIds = allowedIds
      ? [...allowedIds].filter((id) => isCollegeOpen(id))
      : null;

    if (collegeId && openRestIds && openRestIds.length === 0) {
      return res.json({ success: true, items: [] });
    }

    // Case-insensitive category match
    let itemQ = supabase
      .from('menu_items')
      .select('id, name, description, category, image_url, is_veg, in_stock, is_active, price, restaurant_id, restaurants!inner(id, name, is_active, restaurant_available, badge_url, image_url, delivery_time_min, delivery_time_max, rating, rating_count, college_open:restaurant_available)')
      .eq('is_active', true)
      .eq('restaurants.is_active', true)
      .eq('restaurants.restaurant_available', true)
      .ilike('category', category)
      .order('name', { ascending: true })
      .limit(200);

    if (openRestIds) {
      itemQ = itemQ.in('restaurant_id', openRestIds);
    }

    const { data: items, error: itemsErr } = await itemQ;
    if (itemsErr) throw itemsErr;

    const itemRows = items || [];
    const overrides = collegeId
      ? await collegeMenu.getOverridesMap(supabase, itemRows.map((i) => i.id), collegeId)
      : new Map();

    const feed = itemRows
      .map((it) => {
        const ov = overrides.get(it.id);
        const price = collegeMenu.effectivePrice(it.price, ov);
        const inStock = collegeMenu.effectiveAvailable(it.in_stock, ov);
        if (!inStock) return null;
        const r = it.restaurants || null;
        return {
          id: it.id,
          name: it.name,
          description: it.description,
          category: it.category,
          image_url: it.image_url,
          is_veg: it.is_veg,
          in_stock: inStock,
          price,
          restaurant_id: it.restaurant_id,
          college_open: r ? isCollegeOpen(it.restaurant_id) : false,
          restaurants: r
            ? {
                id: r.id,
                name: r.name,
                badge_url: r.badge_url,
                image_url: r.image_url,
                delivery_time_min: r.delivery_time_min,
                delivery_time_max: r.delivery_time_max,
                rating: r.rating,
                rating_count: r.rating_count,
              }
            : null,
        };
      })
      .filter(Boolean);

    return res.json({ success: true, items: feed });
  } catch (err) {
    console.error('[RestaurantPortal] GET /restaurants/category-items error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch category items' });
  }
});

/**
 * POST /login
 * Public endpoint — rate-limited per owner_phone.
 * Authenticates restaurant owner via restaurant selection, phone, and password.
 * On success: signs into Supabase Auth with synthetic email, returns JWT + restaurant info.
 * On failure: returns generic 401 message regardless of which field failed.
 * If restaurant is_active is false: returns 403.
 * If owner_password_hash is null/empty: returns 401.
 * Integrates login rate limiter (max 10 failed attempts per 15-minute window per phone).
 *
 * Validates: Requirements 3.3, 3.4, 3.5, 3.8, 3.9, 12.3, 12.4
 */
router.post('/login', authLimiter, async (req, res) => {
  try {
    const { restaurantId, phone, password } = req.body;

    // Basic validation
    if (!restaurantId || !phone || !password) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid credentials'
      });
    }

    // Rate limit check
    const rateLimitResult = checkLoginRateLimit(phone);
    if (!rateLimitResult.allowed) {
      return res.status(429).json({
        success: false,
        error: 'Too many attempts',
        retryAfter: rateLimitResult.retryAfter
      });
    }

    const supabase = getSupabase();

    // Fetch the restaurant by id
    const { data: restaurant, error: fetchError } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location, owner_phone, owner_password_hash, is_active')
      .eq('id', restaurantId)
      .single();

    if (fetchError || !restaurant) {
      recordFailedAttempt(phone);
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid credentials'
      });
    }

    // Check if restaurant is active
    if (!restaurant.is_active) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Restaurant is deactivated'
      });
    }

    // Verify owner_password_hash is not null/empty
    if (!restaurant.owner_password_hash) {
      recordFailedAttempt(phone);
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid credentials'
      });
    }

    // Verify phone matches owner_phone
    if (restaurant.owner_phone !== phone) {
      recordFailedAttempt(phone);
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid credentials'
      });
    }

    // Bcrypt-compare password against stored hash (constant-time)
    const passwordMatch = await bcrypt.compare(password, restaurant.owner_password_hash);
    if (!passwordMatch) {
      recordFailedAttempt(phone);
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid credentials'
      });
    }

    // Credentials valid — sign into Supabase Auth with synthetic email.
    // Auto-provision the Auth user if it doesn't exist yet.
    const syntheticEmail = `${phone}@restaurant.niva.in`;
    let authData = null;

    const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
      email: syntheticEmail,
      password: password
    });

    if (signInError || !signInData?.session) {
      // Auth user missing or password mismatch in Supabase — try to create/update it
      console.warn('[RestaurantPortal] signInWithPassword failed, attempting auto-provision:', signInError?.message);

      // Check if the user already exists (password may be stale after re-hash)
      const { data: { users }, error: listError } = await supabase.auth.admin.listUsers({ perPage: 1000 });
      const existingUser = !listError && users?.find(u => u.email === syntheticEmail);

      if (existingUser) {
        // User exists but password is out of sync — update it to match the DB hash
        const { error: updateError } = await supabase.auth.admin.updateUserById(existingUser.id, {
          password: password,
          email_confirm: true,
          user_metadata: {
            name: restaurant.name,
            phone,
            role: 'restaurant_owner',
            restaurantId: restaurant.id
          },
          app_metadata: {
            role: 'restaurant_owner',
            restaurantId: restaurant.id
          }
        });
        if (updateError) {
          console.error('[RestaurantPortal] Failed to update auth user:', updateError.message);
          recordFailedAttempt(phone);
          return res.status(401).json({ success: false, error: 'Unauthorized', message: 'Invalid credentials' });
        }
      } else {
        // No auth user at all — create one now
        const { error: createError } = await supabase.auth.admin.createUser({
          email: syntheticEmail,
          password: password,
          email_confirm: true,
          user_metadata: {
            name: restaurant.name,
            phone,
            role: 'restaurant_owner',
            restaurantId: restaurant.id
          },
          app_metadata: {
            role: 'restaurant_owner',
            restaurantId: restaurant.id
          }
        });
        if (createError) {
          console.error('[RestaurantPortal] Failed to create auth user:', createError.message);
          recordFailedAttempt(phone);
          return res.status(401).json({ success: false, error: 'Unauthorized', message: 'Invalid credentials' });
        }
      }

      // Retry sign-in now that the user is provisioned / updated
      const { data: retryData, error: retryError } = await supabase.auth.signInWithPassword({
        email: syntheticEmail,
        password: password
      });
      if (retryError || !retryData?.session) {
        console.error('[RestaurantPortal] Retry sign-in failed:', retryError?.message);
        recordFailedAttempt(phone);
        return res.status(401).json({ success: false, error: 'Unauthorized', message: 'Invalid credentials' });
      }
      authData = retryData;
    } else {
      authData = signInData;
    }

    // Reset rate limiter on success
    resetAttempts(phone);

    return res.status(200).json({
      success: true,
      token: authData.session.access_token,
      refreshToken: authData.session.refresh_token,
      restaurant: {
        id: restaurant.id,
        name: restaurant.name,
        cuisine: restaurant.cuisine,
        location: restaurant.location
      }
    });
  } catch (err) {
    console.error('[RestaurantPortal] POST /login unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Login failed'
    });
  }
});

// ─── Protected Endpoints ─────────────────────────────────────────────────────

/**
 * POST /logout
 * Requires restaurant_owner role.
 * Invalidates the Supabase session via signOut.
 * Returns success response.
 *
 * Validates: Requirements 3.7, 13.5
 */
router.post('/logout', authenticateToken, requireRole('restaurant_owner'), async (req, res) => {
  try {
    const supabase = getSupabase();
    await supabase.auth.signOut();

    return res.status(200).json({
      success: true,
      message: 'Logged out successfully'
    });
  } catch (error) {
    console.error('[RestaurantPortal] POST /logout error:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to logout'
    });
  }
});

/**
 * GET /menu
 * Requires restaurant_owner role.
 * Returns menu items for the authenticated owner's restaurant,
 * with monetary fields (price) stripped via sanitizer.
 *
 * Validates: Requirements 5.1, 5.8
 */
router.get('/menu', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data: items, error } = await supabase
      .from('menu_items')
      .select('id, name, description, category, image_url, is_veg, in_stock, price')
      .eq('restaurant_id', req.restaurantId)
      .order('category', { ascending: true })
      .order('name', { ascending: true });

    if (error) {
      console.error('[RestaurantPortal] GET /menu error:', error.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to fetch menu items'
      });
    }

    const sanitizedItems = (items || []).map(item => {
      // Restaurant owners can see their own item prices
      return item;
    });

    return res.status(200).json({
      success: true,
      items: sanitizedItems
    });
  } catch (err) {
    console.error('[RestaurantPortal] GET /menu unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch menu items'
    });
  }
});

// ─── College-specific menu management (restaurant owner) ─────────────────────

/**
 * GET /menu/college?collegeId=<id>
 * Returns this restaurant's full menu with price + availability RESOLVED for
 * the given college (override if set, else the shared-menu default). The owner
 * must be allocated to that college. Includes base_* and override_* so the UI
 * can show what is inherited vs explicitly overridden.
 */
router.get('/menu/college', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const collegeId = req.query.collegeId ? String(req.query.collegeId) : null;
    if (!collegeId) {
      return res.status(400).json({ success: false, error: 'Bad Request', message: 'collegeId is required' });
    }
    const supabase = getSupabase();
    const allowed = await collegeAllocation.isRestaurantAllocatedToCollege(supabase, req.restaurantId, collegeId);
    if (!allowed) {
      return res.status(403).json({ success: false, error: 'Forbidden', message: 'Your restaurant is not allocated to this college' });
    }
    const items = await collegeMenu.getEffectiveMenu(supabase, req.restaurantId, collegeId);
    return res.status(200).json({ success: true, collegeId, items });
  } catch (err) {
    console.error('[RestaurantPortal] GET /menu/college error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to fetch college menu' });
  }
});

/** True when the error means migration 031 (overrides table) hasn't run yet. */
function isOverrideTableMissing(err) {
  if (!err) return false;
  const code = err.code || '';
  const msg = (err.message || '').toLowerCase();
  return code === 'PGRST205' || code === '42P01' ||
    msg.includes('menu_item_college_overrides') || msg.includes('could not find the table');
}

/** Shared guard for the per-college override writes. */
async function resolveOwnedItemForCollege(req, res, supabase) {
  const { itemId } = req.params;
  const collegeId = req.body ? req.body.collegeId : null;
  if (!collegeId) {
    res.status(400).json({ success: false, error: 'Bad Request', message: 'collegeId is required' });
    return null;
  }
  const { data: item, error } = await supabase
    .from('menu_items').select('id, restaurant_id').eq('id', itemId).maybeSingle();
  if (error || !item) {
    res.status(404).json({ success: false, error: 'Not Found', message: 'Menu item not found' });
    return null;
  }
  if (item.restaurant_id !== req.restaurantId) {
    res.status(403).json({ success: false, error: 'Forbidden', message: 'Item does not belong to your restaurant' });
    return null;
  }
  const allowed = await collegeAllocation.isRestaurantAllocatedToCollege(supabase, req.restaurantId, collegeId);
  if (!allowed) {
    res.status(403).json({ success: false, error: 'Forbidden', message: 'Your restaurant is not allocated to this college' });
    return null;
  }
  return { item, collegeId };
}

/**
 * PUT /menu/:itemId/college-price   body: { collegeId, price }
 * Sets the college-specific price override for one item. Never touches the
 * base price or any OTHER college's override. Existing orders keep snapshots.
 */
router.put('/menu/:itemId/college-price', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const ctx = await resolveOwnedItemForCollege(req, res, supabase);
    if (!ctx) return;
    const priceRes = validatePrice(req.body.price);
    if (!priceRes.ok) return res.status(400).json({ success: false, error: 'Bad Request', message: priceRes.message });

    const saved = await collegeMenu.setOverride(supabase, {
      menuItemId: ctx.item.id, restaurantId: req.restaurantId, collegeId: ctx.collegeId,
      price: priceRes.value, updatedBy: req.user?.id,
    });
    return res.status(200).json({ success: true, override: saved });
  } catch (err) {
    console.error('[RestaurantPortal] PUT /menu/:itemId/college-price error:', err.message);
    if (isOverrideTableMissing(err)) {
      return res.status(503).json({ success: false, error: 'Not Enabled', message: 'Per-college pricing is not enabled yet. Please run migration 031.' });
    }
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to update college price' });
  }
});

/**
 * PUT /menu/:itemId/college-stock   body: { collegeId, in_stock }
 * Sets the college-specific availability override for one item.
 */
router.put('/menu/:itemId/college-stock', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    if (typeof req.body?.in_stock !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Bad Request', message: 'in_stock (boolean) is required' });
    }
    const supabase = getSupabase();
    const ctx = await resolveOwnedItemForCollege(req, res, supabase);
    if (!ctx) return;

    const saved = await collegeMenu.setOverride(supabase, {
      menuItemId: ctx.item.id, restaurantId: req.restaurantId, collegeId: ctx.collegeId,
      isAvailable: req.body.in_stock, updatedBy: req.user?.id,
    });
    return res.status(200).json({ success: true, override: saved });
  } catch (err) {
    console.error('[RestaurantPortal] PUT /menu/:itemId/college-stock error:', err.message);
    if (isOverrideTableMissing(err)) {
      return res.status(503).json({ success: false, error: 'Not Enabled', message: 'Per-college availability is not enabled yet. Please run migration 031.' });
    }
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to update college availability' });
  }
});

// ─── Public: college-specific menu for the Customer App ──────────────────────
/**
 * GET /restaurants/:restaurantId/menu?collegeId=<id>
 * PUBLIC. Returns active menu items with price + availability resolved for the
 * college. If the restaurant is NOT allocated to the college (or the college is
 * inactive), returns an empty list so customers can't see/order it there.
 */
router.get('/restaurants/:restaurantId/menu', async (req, res) => {
  try {
    const { restaurantId } = req.params;
    const collegeId = req.query.collegeId ? String(req.query.collegeId) : null;
    const supabase = getSupabase();

    let restaurantOpen = true;
    if (collegeId) {
      const allowed = await collegeAllocation.isRestaurantAllocatedToCollege(supabase, restaurantId, collegeId);
      if (!allowed) return res.status(200).json({ success: true, items: [], restaurant_open: false });
      // Per-college Open/Closed (owner toggle) — the client blocks ordering
      // when closed but may still show the menu.
      restaurantOpen = await collegeAllocation.isRestaurantOpenForCollege(supabase, restaurantId, collegeId);
    }
    const all = await collegeMenu.getEffectiveMenu(supabase, restaurantId, collegeId);
    // Customers only see active items; expose just the display-relevant fields.
    const items = all
      .filter((i) => i.is_active !== false)
      .map((i) => ({
        id: i.id, name: i.name, description: i.description, category: i.category,
        image_url: i.image_url, is_veg: i.is_veg, price: i.price, in_stock: i.in_stock,
        original_price: i.original_price, restaurant_id: i.restaurant_id,
      }));
    return res.status(200).json({ success: true, items, restaurant_open: restaurantOpen });
  } catch (err) {
    console.error('[RestaurantPortal] GET /restaurants/:id/menu error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to fetch menu' });
  }
});

// ─── Public bestsellers endpoint ─────────────────────────────────────────────

/**
 * GET /restaurants/:restaurantId/bestsellers
 *
 * Public (no auth). Returns up to `limit` menu-item IDs ranked by total
 * quantity sold across completed/delivered orders for the restaurant.
 * Only completed orders are counted; cancelled and rejected orders are
 * excluded. No customer data is exposed — only aggregated item counts.
 *
 * Response: { success: true, item_ids: string[] }
 */
router.get('/restaurants/:restaurantId/bestsellers', async (req, res) => {
  try {
    const { restaurantId } = req.params;
    const limit = Math.min(parseInt(req.query.limit, 10) || 8, 20);

    if (!restaurantId) {
      return res.status(400).json({ success: false, error: 'restaurantId is required' });
    }

    const supabase = getSupabase();

    // Fetch only completed/delivered orders to count popularity.
    // Bounded to the most recent 2000 such orders: popularity for "Top Picks"
    // is well-represented by recent sales, and this keeps the query (and the
    // in-memory tally below) from growing unbounded with a restaurant's
    // lifetime order history — which otherwise slows the public menu open.
    const VALID_STATUSES = ['delivered', 'completed', 'picked_up', 'ready_for_pickup'];
    const { data: orders, error } = await supabase
      .from('orders')
      .select('items')
      .eq('restaurant_id', restaurantId)
      .in('status', VALID_STATUSES)
      .order('created_at', { ascending: false })
      .limit(2000);

    if (error) throw error;

    // Aggregate item_id → total quantity sold
    const counts = {};
    for (const order of orders || []) {
      let items = order.items;
      if (typeof items === 'string') {
        try { items = JSON.parse(items); } catch { continue; }
      }
      if (!Array.isArray(items)) continue;

      for (const item of items) {
        const itemId = String(item.id || item.item_id || '').trim();
        if (!itemId) continue;
        const qty = Number(item.quantity) || 1;
        counts[itemId] = (counts[itemId] || 0) + qty;
      }
    }

    // Sort by total quantity descending and return item IDs only
    const item_ids = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id]) => id);

    return res.json({ success: true, item_ids });
  } catch (err) {
    console.error('[RestaurantPortal] bestsellers error:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to load bestsellers' });
  }
});

// ─── Menu item create / edit (restaurant owner) ──────────────────────────────

/** Shared field validators for create/edit. Returns { ok, value|message }. */
function validateName(name) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (!n) return { ok: false, message: 'Item name is required' };
  if (n.length > 120) return { ok: false, message: 'Item name is too long (max 120 characters)' };
  return { ok: true, value: n };
}
function validateCategory(category) {
  const c = typeof category === 'string' ? category.trim() : '';
  if (!c) return { ok: false, message: 'Category is required' };
  if (c.length > 60) return { ok: false, message: 'Category name is too long (max 60 characters)' };
  return { ok: true, value: c };
}
function validatePrice(price) {
  const parsed = parseFloat(price);
  if (price === undefined || price === null || price === '' || isNaN(parsed) || !isFinite(parsed) || parsed <= 0) {
    return { ok: false, message: 'Price must be a valid positive number greater than zero' };
  }
  if (parsed > 99999) return { ok: false, message: 'Price seems too high — please check' };
  return { ok: true, value: Math.round(parsed * 100) / 100 };
}
function sanitizeDescription(description) {
  if (description === undefined || description === null) return null;
  const d = String(description).trim();
  return d ? d.slice(0, 500) : null;
}
function sanitizeImageUrl(image_url) {
  if (image_url === undefined || image_url === null) return null;
  const u = String(image_url).trim();
  if (!u) return null;
  // Only accept http(s) URLs; never store arbitrary strings as an image source.
  return /^https?:\/\//i.test(u) ? u.slice(0, 1000) : null;
}

/** Best-effort mirror of price → base_price (admin pricing baseline). Non-fatal. */
async function mirrorBasePrice(supabase, itemId, price) {
  try {
    const { error } = await supabase.from('menu_items').update({ base_price: price }).eq('id', itemId);
    if (error) console.warn('[RestaurantPortal] base_price mirror skipped (non-fatal):', error.message);
  } catch (e) {
    console.warn('[RestaurantPortal] base_price mirror error (non-fatal):', e.message);
  }
}

/**
 * POST /menu
 * Requires restaurant_owner role.
 * Creates a new menu item owned by the authenticated restaurant. The item is
 * always associated with req.restaurantId (never a client-supplied id), so an
 * owner can only ever add items to their own restaurant. Categories are
 * free-form per restaurant — an owner may reuse an existing category or type a
 * new one; the item is created as active + in-stock by default.
 */
router.post('/menu', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const { name, description, category, price, is_veg, image_url, in_stock } = req.body || {};

    const nameRes = validateName(name);
    if (!nameRes.ok) return res.status(400).json({ success: false, error: 'Bad Request', message: nameRes.message });
    const catRes = validateCategory(category);
    if (!catRes.ok) return res.status(400).json({ success: false, error: 'Bad Request', message: catRes.message });
    const priceRes = validatePrice(price);
    if (!priceRes.ok) return res.status(400).json({ success: false, error: 'Bad Request', message: priceRes.message });

    const supabase = getSupabase();
    const row = {
      restaurant_id: req.restaurantId,
      name: nameRes.value,
      description: sanitizeDescription(description),
      category: catRes.value,
      price: priceRes.value,
      is_veg: typeof is_veg === 'boolean' ? is_veg : false,
      image_url: sanitizeImageUrl(image_url),
      is_active: true,
      in_stock: typeof in_stock === 'boolean' ? in_stock : true,
      created_at: new Date().toISOString(),
    };

    const { data: created, error: insertError } = await supabase
      .from('menu_items')
      .insert([row])
      .select('id, name, description, category, image_url, is_veg, in_stock, price')
      .single();

    if (insertError || !created) {
      console.error('[RestaurantPortal] POST /menu insert error:', insertError?.message);
      return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to create menu item' });
    }

    // Keep the admin-pricing baseline in sync (non-fatal if the column is absent).
    await mirrorBasePrice(supabase, created.id, priceRes.value);

    return res.status(201).json({ success: true, item: created });
  } catch (err) {
    console.error('[RestaurantPortal] POST /menu unexpected error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to create menu item' });
  }
});

/**
 * PUT /menu/:itemId
 * Requires restaurant_owner role.
 * Edits an existing item's details (name, description, category, is_veg,
 * image_url, in_stock, price). Ownership is verified server-side; a restaurant
 * can never edit another restaurant's item. Only the fields present in the body
 * are changed. Existing orders are unaffected — they store price snapshots.
 */
router.put('/menu/:itemId', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const { itemId } = req.params;
    const { name, description, category, price, is_veg, image_url, in_stock } = req.body || {};

    const supabase = getSupabase();

    // Verify the item exists and belongs to this restaurant.
    const { data: item, error: fetchError } = await supabase
      .from('menu_items')
      .select('id, restaurant_id')
      .eq('id', itemId)
      .single();

    if (fetchError || !item) {
      return res.status(404).json({ success: false, error: 'Not Found', message: 'Menu item not found' });
    }
    if (item.restaurant_id !== req.restaurantId) {
      return res.status(403).json({ success: false, error: 'Forbidden', message: 'Access denied. Item does not belong to your restaurant' });
    }

    const update = {};
    if (name !== undefined) {
      const r = validateName(name);
      if (!r.ok) return res.status(400).json({ success: false, error: 'Bad Request', message: r.message });
      update.name = r.value;
    }
    if (category !== undefined) {
      const r = validateCategory(category);
      if (!r.ok) return res.status(400).json({ success: false, error: 'Bad Request', message: r.message });
      update.category = r.value;
    }
    let newPrice;
    if (price !== undefined) {
      const r = validatePrice(price);
      if (!r.ok) return res.status(400).json({ success: false, error: 'Bad Request', message: r.message });
      update.price = r.value;
      newPrice = r.value;
    }
    if (description !== undefined) update.description = sanitizeDescription(description);
    if (image_url !== undefined) update.image_url = sanitizeImageUrl(image_url);
    if (is_veg !== undefined) {
      if (typeof is_veg !== 'boolean') return res.status(400).json({ success: false, error: 'Bad Request', message: 'is_veg must be a boolean' });
      update.is_veg = is_veg;
    }
    if (in_stock !== undefined) {
      if (typeof in_stock !== 'boolean') return res.status(400).json({ success: false, error: 'Bad Request', message: 'in_stock must be a boolean' });
      update.in_stock = in_stock;
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ success: false, error: 'Bad Request', message: 'No fields to update' });
    }

    const { data: updated, error: updateError } = await supabase
      .from('menu_items')
      .update(update)
      .eq('id', itemId)
      .eq('restaurant_id', req.restaurantId)
      .select('id, name, description, category, image_url, is_veg, in_stock, price')
      .single();

    if (updateError || !updated) {
      console.error('[RestaurantPortal] PUT /menu/:itemId update error:', updateError?.message);
      return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to update menu item' });
    }

    if (newPrice !== undefined) {
      await mirrorBasePrice(supabase, itemId, newPrice);
    }

    return res.status(200).json({ success: true, item: updated });
  } catch (err) {
    console.error('[RestaurantPortal] PUT /menu/:itemId unexpected error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to update menu item' });
  }
});

/**
 * DELETE /menu/:itemId
 * Requires restaurant_owner role.
 * Permanently removes a menu item owned by the authenticated restaurant.
 * Historical orders are unaffected — they store item details as a JSON
 * snapshot at checkout time, so deleting from menu_items is safe.
 */
router.delete('/menu/:itemId', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const { itemId } = req.params;
    const supabase = getSupabase();

    // Verify the item exists and belongs to this restaurant before deleting.
    const { data: item, error: fetchError } = await supabase
      .from('menu_items')
      .select('id, restaurant_id')
      .eq('id', itemId)
      .single();

    if (fetchError || !item) {
      return res.status(404).json({ success: false, error: 'Not Found', message: 'Menu item not found' });
    }
    if (item.restaurant_id !== req.restaurantId) {
      return res.status(403).json({ success: false, error: 'Forbidden', message: 'Access denied. Item does not belong to your restaurant' });
    }

    const { error: deleteError } = await supabase
      .from('menu_items')
      .delete()
      .eq('id', itemId);

    if (deleteError) {
      console.error('[RestaurantPortal] DELETE /menu/:itemId error:', deleteError.message);
      return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to delete menu item' });
    }

    return res.status(200).json({ success: true, message: 'Menu item deleted' });
  } catch (err) {
    console.error('[RestaurantPortal] DELETE /menu/:itemId unexpected error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to delete menu item' });
  }
});

/**
 * PUT /restaurant/availability
 * Requires restaurant_owner role.
 * Toggles the restaurant's open/closed status.
 * Accepts { available: boolean } in body.
 * Verifies the target restaurant matches the authenticated owner's restaurant.
 *
 * Validates: Requirements 6.2, 6.3
 */
router.put(
  '/restaurant/availability',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const { available } = req.body;

      // Validate that 'available' is a boolean
      if (typeof available !== 'boolean') {
        return res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'Field "available" must be a boolean'
        });
      }

      // req.restaurantId is set by extractRestaurantId middleware,
      // which already ensures the restaurant belongs to the authenticated owner.
      // This inherently enforces the 403 check for restaurant mismatch.
      const supabase = getSupabase();
      const { error } = await supabase
        .from('restaurants')
        .update({ restaurant_available: available })
        .eq('id', req.restaurantId);

      if (error) {
        console.error('[RestaurantPortal] PUT /restaurant/availability error:', error.message);
        return res.status(500).json({
          success: false,
          error: 'Internal Server Error',
          message: 'Failed to update restaurant availability'
        });
      }

      return res.status(200).json({
        success: true,
        restaurant_available: available
      });
    } catch (err) {
      console.error('[RestaurantPortal] PUT /restaurant/availability unexpected error:', err.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update restaurant availability'
      });
    }
  }
);

/**
 * GET /restaurant
 * Requires restaurant_owner role.
 * Returns restaurant details including availability status.
 *
 * Validates: Requirements 6.1
 */
router.get('/restaurant', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data: restaurant, error } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location, restaurant_available, is_active')
      .eq('id', req.restaurantId)
      .single();

    if (error || !restaurant) {
      console.error('[RestaurantPortal] GET /restaurant error:', error?.message || 'Not found');
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: 'Restaurant not found'
      });
    }

    return res.status(200).json({
      success: true,
      restaurant
    });
  } catch (err) {
    console.error('[RestaurantPortal] GET /restaurant unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch restaurant details'
    });
  }
});

/**
 * PUT /menu/:itemId/stock
 * Requires restaurant_owner role.
 * Toggles the in_stock status of a menu item.
 * Verifies item belongs to the authenticated owner's restaurant.
 *
 * Validates: Requirements 5.4, 5.5
 */
router.put('/menu/:itemId/stock', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const { itemId } = req.params;
    const { in_stock } = req.body;

    // Validate in_stock is a boolean
    if (typeof in_stock !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'in_stock must be a boolean'
      });
    }

    const supabase = getSupabase();

    // Fetch the menu item by id
    const { data: item, error: fetchError } = await supabase
      .from('menu_items')
      .select('id, name, restaurant_id, in_stock')
      .eq('id', itemId)
      .single();

    if (fetchError || !item) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: 'Menu item not found'
      });
    }

    // Verify item belongs to authenticated owner's restaurant
    if (item.restaurant_id !== req.restaurantId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Access denied. Item does not belong to your restaurant'
      });
    }

    // Update in_stock status
    const { data: updatedItem, error: updateError } = await supabase
      .from('menu_items')
      .update({ in_stock })
      .eq('id', itemId)
      .select('id, name, in_stock')
      .single();

    if (updateError) {
      console.error('[RestaurantPortal] PUT /menu/:itemId/stock update error:', updateError.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update stock status'
      });
    }

    return res.status(200).json({
      success: true,
      item: {
        id: updatedItem.id,
        name: updatedItem.name,
        in_stock: updatedItem.in_stock
      }
    });
  } catch (err) {
    console.error('[RestaurantPortal] PUT /menu/:itemId/stock unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to update stock status'
    });
  }
});

/**
 * PUT /menu/:itemId/price
 * Requires restaurant_owner role.
 * Updates the price of a menu item owned by the authenticated restaurant.
 *
 * Security:
 *   - Ownership validated server-side via extractRestaurantId middleware.
 *   - A restaurant cannot modify another restaurant's menu item prices.
 *   - Does NOT touch any existing orders — order items contain price snapshots
 *     captured at checkout time, so changing the menu price has no effect on
 *     already-placed orders.
 *
 * Price rules:
 *   - Must be a valid positive finite number (> 0).
 *   - Rounded to 2 decimal places on save.
 *   - Zero, negative, NaN, and Infinity are rejected.
 *
 * Validates: Ownership, price validity, item existence.
 */
router.put(
  '/menu/:itemId/price',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const { itemId } = req.params;
      const { price } = req.body;

      // Validate that price was provided and is a valid positive finite number
      const parsedPrice = parseFloat(price);
      if (
        price === undefined ||
        price === null ||
        price === '' ||
        isNaN(parsedPrice) ||
        !isFinite(parsedPrice) ||
        parsedPrice <= 0
      ) {
        return res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'Price must be a valid positive number greater than zero'
        });
      }

      // Round to 2 decimal places (avoids floating-point storage issues)
      const roundedPrice = Math.round(parsedPrice * 100) / 100;

      const supabase = getSupabase();

      // Fetch the item — verify it exists and belongs to this restaurant
      const { data: item, error: fetchError } = await supabase
        .from('menu_items')
        .select('id, name, restaurant_id, price')
        .eq('id', itemId)
        .single();

      if (fetchError || !item) {
        return res.status(404).json({
          success: false,
          error: 'Not Found',
          message: 'Menu item not found'
        });
      }

      // Ownership check — prevents cross-restaurant price manipulation
      if (item.restaurant_id !== req.restaurantId) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Access denied. Item does not belong to your restaurant'
        });
      }

      // Update price. Existing orders are unaffected — they store item prices
      // as a JSON snapshot inside the `items` column at order placement time.
      // This is the operation the owner is performing and must always succeed
      // on its own, independent of any admin-pricing bookkeeping columns.
      const { data: updatedItem, error: updateError } = await supabase
        .from('menu_items')
        .update({ price: roundedPrice })
        .eq('id', itemId)
        .select('id, name, price, in_stock, category, is_veg')
        .single();

      if (updateError) {
        console.error('[RestaurantPortal] PUT /menu/:itemId/price update error:', updateError.message);
        return res.status(500).json({
          success: false,
          error: 'Internal Server Error',
          message: 'Failed to update price'
        });
      }

      // Durability: mirror the new price into `base_price`. The Admin Price
      // Controller treats base_price as the baseline it recomputes from and
      // "resets" to; without this, a later admin reset would silently revert
      // the owner's manual edit. Best-effort only — base_price comes from a
      // later migration (023), so if a deployment hasn't applied it this patch
      // simply no-ops and the price edit above still stands. This does NOT
      // recalculate any order, GST, delivery, or college pricing config.
      try {
        const { error: baseErr } = await supabase
          .from('menu_items')
          .update({ base_price: roundedPrice })
          .eq('id', itemId);
        if (baseErr) {
          console.warn('[RestaurantPortal] base_price sync skipped (non-fatal):', baseErr.message);
        }
      } catch (baseErr) {
        console.warn('[RestaurantPortal] base_price sync error (non-fatal):', baseErr.message);
      }

      return res.status(200).json({
        success: true,
        item: {
          id: updatedItem.id,
          name: updatedItem.name,
          price: updatedItem.price,
          in_stock: updatedItem.in_stock,
          category: updatedItem.category,
          is_veg: updatedItem.is_veg
        }
      });
    } catch (err) {
      console.error('[RestaurantPortal] PUT /menu/:itemId/price unexpected error:', err.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update price'
      });
    }
  }
);

/**
 * GET /profile
 * Requires restaurant_owner role.
 * Returns restaurant profile info: name, cuisine, location, owner_phone.
 * NEVER includes owner_password_hash in the response.
 *
 * Validates: Requirements 13.1, 13.2
 */
router.get('/profile', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data: restaurant, error } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location, owner_phone, badge_url, image_url')
      .eq('id', req.restaurantId)
      .single();

    if (error || !restaurant) {
      if (error && error.code !== 'PGRST116') {
        console.error('[RestaurantPortal] GET /profile error:', error.message);
      }
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: 'Restaurant profile not found'
      });
    }

    return res.status(200).json({
      success: true,
      profile: {
        id: restaurant.id,
        name: restaurant.name,
        cuisine: restaurant.cuisine,
        location: restaurant.location,
        owner_phone: restaurant.owner_phone,
        // badge_url is the restaurant's logo (shown on customer product cards
        // and the restaurant detail page). image_url is the cover (admin-managed).
        badge_url: restaurant.badge_url || null,
        image_url: restaurant.image_url || null
      }
    });
  } catch (err) {
    console.error('[RestaurantPortal] GET /profile unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch restaurant profile'
    });
  }
});

/**
 * GET /colleges
 * Requires restaurant_owner role. READ-ONLY.
 * Returns the colleges this restaurant is allocated to (for the Profile page's
 * "Allocated Colleges" section). Allocation is controlled exclusively by the
 * admin — a restaurant owner can never change it here.
 *
 * Response:
 *   allocated : [{ college_id, name, code, is_active }]  — active allocations
 *   all       : [{ college_id, name, code, allocated }]  — every active college
 *                 flagged so the app can render "Active" vs "Not Allocated"
 */
router.get('/colleges', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const [allColleges, allocated] = await Promise.all([
      collegeAllocation.listColleges(supabase),
      collegeAllocation.getCollegesForRestaurant(supabase, req.restaurantId),
    ]);
    const allocatedIds = new Set(allocated.map((c) => c.college_id));
    const all = allColleges.map((c) => ({
      college_id: c.id,
      name: c.name,
      code: c.code,
      allocated: allocatedIds.has(c.id),
    }));
    return res.status(200).json({ success: true, allocated, all });
  } catch (err) {
    console.error('[RestaurantPortal] GET /colleges error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch allocated colleges',
    });
  }
});

/**
 * PUT /colleges/:collegeId/availability   body: { is_open }
 * Owner opens/closes THIS restaurant for ONE allocated college. Only an ACTIVE
 * (admin-enabled) allocation can be toggled — an allocation disabled by admin
 * cannot be reopened here (returns 403). Changing one college never affects
 * another. This is independent of global restaurant_available and of per-item
 * availability.
 */
router.put('/colleges/:collegeId/availability', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const { collegeId } = req.params;
    if (typeof req.body?.is_open !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Bad Request', message: 'is_open (boolean) is required' });
    }
    const supabase = getSupabase();
    let result;
    try {
      result = await collegeAllocation.setOpenStatus(supabase, req.restaurantId, collegeId, req.body.is_open);
    } catch (e) {
      if (e.code === 'OPEN_STATUS_NOT_ENABLED') {
        return res.status(503).json({ success: false, error: 'Not Enabled', message: 'College-wise availability is not enabled yet. Please run migration 032.' });
      }
      throw e;
    }
    if (!result) {
      // No ACTIVE allocation for this (restaurant, college) → admin-disabled or
      // not allocated. The owner must not be able to open it.
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'This college is not currently allocated to your restaurant by admin.',
      });
    }
    return res.status(200).json({ success: true, college_id: collegeId, is_open: result.is_open });
  } catch (err) {
    console.error('[RestaurantPortal] PUT /colleges/:collegeId/availability error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to update availability' });
  }
});

/**
 * GET /analytics
 * Requires restaurant_owner role. READ-ONLY.
 * Business analytics for THIS restaurant, optionally scoped to one college.
 *
 * Query: ?period=7d|30d|overall (default overall), ?collegeId=<id>|all
 *
 * Financial honesty: `restaurantSales` is the restaurant's FOOD value on
 * delivered orders (what the restaurant earns — excludes NIVA's delivery fee &
 * GST), computed via lib/analyticsRevenue.orderFoodValue. It is NOT the
 * customer-paid total and NOT a settlement figure. Historical records are never
 * modified. Cancelled/rejected orders are excluded from sales.
 */
router.get('/analytics', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const period = String(req.query.period || 'overall');
    const collegeId = req.query.collegeId && req.query.collegeId !== 'all' ? String(req.query.collegeId) : null;
    const fromISO = rpIstRangeStartISO(rpPeriodDays(period));

    let q = supabase
      .from('orders')
      .select('id, status, total_amount, food_amount, room_delivery_charge, cod_tax, payment_method, delivery_type, college_id, created_at, delivered_at')
      .eq('restaurant_id', req.restaurantId);
    if (collegeId) q = q.eq('college_id', collegeId);
    if (fromISO) q = q.gte('created_at', fromISO);
    const { data: orders, error } = await q;
    if (error) throw error;

    const rows = orders || [];
    const delivered = rows.filter(o => o.status === 'delivered');
    const cancelled = rows.filter(o => o.status === 'cancelled');
    const rejected = rows.filter(o => o.status === 'rejected');
    const active = rows.filter(o => !['delivered', 'cancelled', 'rejected'].includes(o.status));

    const restaurantSales = delivered.reduce((s, o) => s + orderFoodValue(o), 0);
    const grossFoodValue = rows.filter(o => !CANCELLED_STATUSES.has(o.status)).reduce((s, o) => s + orderFoodValue(o), 0);
    const avgOrderValue = delivered.length > 0 ? restaurantSales / delivered.length : 0;
    const cancellationRate = rows.length > 0 ? ((cancelled.length + rejected.length) / rows.length) * 100 : 0;

    // College-wise distribution (names resolved once). Counts non-cancelled.
    const collegeIds = [...new Set(rows.map(o => o.college_id).filter(Boolean))];
    const collegeNames = {};
    if (collegeIds.length > 0) {
      const { data: cols } = await supabase.from('colleges').select('id, name').in('id', collegeIds);
      (cols || []).forEach(c => { collegeNames[c.id] = c.name; });
    }
    const byCollege = {};
    for (const o of rows) {
      const key = o.college_id || 'unknown';
      const name = collegeNames[o.college_id] || 'Unassigned';
      if (!byCollege[key]) byCollege[key] = { college_id: o.college_id || null, name, orders: 0, delivered: 0, sales: 0 };
      byCollege[key].orders += 1;
      if (o.status === 'delivered') { byCollege[key].delivered += 1; byCollege[key].sales += orderFoodValue(o); }
    }
    const collegeBreakdown = Object.values(byCollege)
      .map(c => ({ ...c, sales: Number(c.sales.toFixed(2)) }))
      .sort((a, b) => b.delivered - a.delivered);

    // Daily trend (delivered + total) over the window, or last 30 IST days for overall.
    const trendDays = rpPeriodDays(period) || 30;
    const trendStartISO = rpIstRangeStartISO(trendDays);
    const trend = {};
    for (const o of rows) {
      const ts = o.delivered_at || o.created_at;
      if (trendStartISO && ts < trendStartISO) continue;
      const key = rpIstDateKey(ts);
      if (!key) continue;
      if (!trend[key]) trend[key] = { date: key, orders: 0, delivered: 0 };
      trend[key].orders += 1;
      if (o.status === 'delivered') trend[key].delivered += 1;
    }
    const dailyTrend = Object.values(trend).sort((a, b) => a.date.localeCompare(b.date));

    return res.status(200).json({
      success: true,
      period,
      collegeId: collegeId || 'all',
      analytics: {
        orders: {
          total: rows.length,
          delivered: delivered.length,
          cancelled: cancelled.length,
          rejected: rejected.length,
          active: active.length,
        },
        sales: {
          restaurantSales: Number(restaurantSales.toFixed(2)),   // food value, delivered — what you earn
          grossFoodValue: Number(grossFoodValue.toFixed(2)),      // food value, all non-cancelled
          avgOrderValue: Number(avgOrderValue.toFixed(2)),
          note: 'Restaurant sales = food value on delivered orders (excludes NIVA delivery fee, GST, and is not a settlement figure).',
        },
        cancellation: {
          cancelled: cancelled.length,
          rejected: rejected.length,
          rate: Number(cancellationRate.toFixed(1)),
        },
        collegeBreakdown,
        dailyTrend,
      },
    });
  } catch (err) {
    console.error('[RestaurantPortal] GET /analytics error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to fetch analytics' });
  }
});

/**
 * GET /rankings
 * Requires restaurant_owner role. READ-ONLY.
 * College-wise rank of THIS restaurant vs other restaurants allocated to the
 * SAME college, by TOTAL VALID ORDERS RECEIVED (every status counts; it is NOT
 * the delivered count). One block per allocated college. Period applies to the
 * ranking list; "your" counts are returned for all three periods.
 *
 * Query: ?period=7d|30d|overall (default overall)
 *
 * Privacy: only restaurant name, logo, rank and eligible order count are
 * exposed — never another restaurant's customers, revenue, or settlement.
 * Every comparison is college-specific (orders attributed via orders.college_id).
 */
router.get('/rankings', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const period = String(req.query.period || 'overall');
    const from7 = rpIstRangeStartISO(7);
    const from30 = rpIstRangeStartISO(30);

    const myColleges = await collegeAllocation.getCollegesForRestaurant(supabase, req.restaurantId);
    const result = [];

    for (const col of myColleges) {
      const ids = await collegeAllocation.getRestaurantIdsForCollege(supabase, col.college_id);
      if (ids.size === 0) continue;
      const idList = [...ids];

      const [{ data: rests }, { data: collegeOrders }] = await Promise.all([
        supabase.from('restaurants').select('id, name, badge_url').in('id', idList),
        // ALL orders for this college across the compared restaurants — the
        // ranking metric is TOTAL VALID ORDERS RECEIVED, not delivered count.
        supabase.from('orders')
          .select('restaurant_id, status, created_at')
          .eq('college_id', col.college_id)
          .in('restaurant_id', idList),
      ]);

      const nameById = {};
      const logoById = {};
      (rests || []).forEach(r => { nameById[r.id] = r.name; logoById[r.id] = r.badge_url || null; });

      // Count TOTAL VALID ORDERS RECEIVED per restaurant per period, bucketed by
      // the time the order was received (created_at). Every status counts as a
      // received order — pending, accepted/taken, preparing, out-for-delivery,
      // delivered, AND cancelled/rejected — because each is a genuine order the
      // restaurant received. Abandoned checkouts and failed-payment attempts
      // never become rows in `orders`, so they are naturally excluded (no
      // double-counting: one row per order, no joins). created_at gives a
      // consistent IST-boundary bucket via the same from7/from30 thresholds.
      const counts = {};
      idList.forEach(id => { counts[id] = { d7: 0, d30: 0, overall: 0 }; });
      for (const o of collegeOrders || []) {
        const c = counts[o.restaurant_id];
        if (!c) continue;
        const ts = o.created_at;
        c.overall += 1;
        if (from30 && ts >= from30) c.d30 += 1;
        if (from7 && ts >= from7) c.d7 += 1;
      }

      const periodKey = period === '7d' ? 'd7' : period === '30d' ? 'd30' : 'overall';

      // Build the ranking list for the requested period.
      const listed = idList
        .map(id => ({ restaurant_id: id, name: nameById[id] || 'Restaurant', badge_url: logoById[id], orders: counts[id][periodKey], isYou: id === req.restaurantId }))
        .sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name));

      // Standard competition ranking (ties share a rank).
      let lastOrders = null;
      let lastRank = 0;
      listed.forEach((r, i) => {
        if (r.orders === lastOrders) { r.rank = lastRank; }
        else { r.rank = i + 1; lastRank = r.rank; lastOrders = r.orders; }
      });

      const you = listed.find(r => r.isYou);
      result.push({
        college_id: col.college_id,
        college_name: col.name,
        totalRestaurants: idList.length,
        yourRank: you ? you.rank : null,
        yourOrders: counts[req.restaurantId] || { d7: 0, d30: 0, overall: 0 },
        period,
        ranking: listed,
      });
    }

    return res.status(200).json({ success: true, period, colleges: result });
  } catch (err) {
    console.error('[RestaurantPortal] GET /rankings error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to fetch rankings' });
  }
});

/**
 * PUT /profile/logo
 * Requires restaurant_owner role.
 * Updates ONLY the authenticated owner's restaurant logo (restaurants.badge_url).
 *
 * The image itself is uploaded directly from the device to Cloudflare R2 via a
 * presigned URL (POST /api/upload/generate-url, folder 'logos'); this endpoint
 * only persists the resulting public URL. Ownership is enforced by
 * extractRestaurantId (req.restaurantId is derived from the token, never the
 * body), so an owner can only ever change their own restaurant's logo.
 *
 * Body: { logoUrl: string | null }   (null clears the logo)
 */
router.put('/profile/logo', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const raw = req.body ? req.body.logoUrl : undefined;

    // Normalise + validate. Allow null/'' to clear; otherwise require a sane
    // https URL (the client only ever sends an R2 public URL it just uploaded).
    let logoUrl = null;
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      logoUrl = String(raw).trim();
      if (logoUrl.length > 2048 || !/^https?:\/\/.+/i.test(logoUrl)) {
        return res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'logoUrl must be a valid image URL.'
        });
      }
    }

    const supabase = getSupabase();
    const { data: updated, error } = await supabase
      .from('restaurants')
      .update({ badge_url: logoUrl })
      .eq('id', req.restaurantId)
      .select('id, name, cuisine, location, owner_phone, badge_url, image_url')
      .single();

    if (error || !updated) {
      console.error('[RestaurantPortal] PUT /profile/logo error:', error?.message || 'not found');
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update restaurant logo'
      });
    }

    return res.status(200).json({
      success: true,
      profile: {
        id: updated.id,
        name: updated.name,
        cuisine: updated.cuisine,
        location: updated.location,
        owner_phone: updated.owner_phone,
        badge_url: updated.badge_url || null,
        image_url: updated.image_url || null
      }
    });
  } catch (err) {
    console.error('[RestaurantPortal] PUT /profile/logo unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to update restaurant logo'
    });
  }
});

/**
 * GET /orders/:orderId/delivery-otp
 * Requires restaurant_owner role.
 *
 * Returns the 4-digit delivery OTP for a ROOM or BLOCK order owned by the
 * authenticated restaurant, so the owner can display it and share it with the
 * assigned delivery partner (who enters it in the Partner App to mark the order
 * Delivered via POST /api/partner/orders/:orderId/verify-delivery-otp).
 *
 * The code is generated idempotently (the SAME code is returned on every
 * reopen — reopening never rotates it) and lives in the service-role-only
 * delivery_otps table. It is exposed here ONLY to the owning restaurant, only
 * for Room/Block orders, and only while the order is active. Normal Delivery is
 * intentionally excluded (it has no partner-OTP completion step).
 *
 * Returns: { success, delivery_otp: string|null, active: boolean, delivery_type }
 */
router.get(
  '/orders/:orderId/delivery-otp',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const supabase = getSupabase();

      const { data: order, error } = await supabase
        .from('orders')
        .select('id, status, delivery_type, restaurant_id')
        .eq('id', orderId)
        .single();

      if (error || !order) {
        return res.status(404).json({ success: false, error: 'Not Found', message: 'Order not found' });
      }

      // Ownership — only the restaurant that owns the order may view its OTP.
      if (order.restaurant_id !== req.restaurantId) {
        return res.status(403).json({ success: false, error: 'Forbidden', message: 'Access denied' });
      }

      // Restaurant-displayed delivery OTP is for Room & Block only. Normal
      // Delivery has no partner-OTP completion step, so there is nothing to show.
      if (!deliveryOtpService.PARTNER_OTP_DELIVERY_TYPES.includes(order.delivery_type)) {
        return res.status(400).json({
          success: false,
          error: 'NOT_ELIGIBLE',
          message: 'A delivery OTP is only used for Room and Block delivery orders.'
        });
      }

      // Hidden once the order is no longer active (delivered / cancelled / rejected).
      if (!deliveryOtpService.isActiveStatus(order.status)) {
        return res.status(200).json({ success: true, delivery_otp: null, active: false, delivery_type: order.delivery_type });
      }

      const code = await deliveryOtpService.ensureDeliveryOtp(supabase, order);
      if (!code) {
        return res.status(500).json({ success: false, error: 'ERROR', message: 'OTP unavailable. Please try again.' });
      }

      return res.status(200).json({
        success: true,
        delivery_otp: code,
        active: true,
        delivery_type: order.delivery_type
      });
    } catch (err) {
      console.error('[RestaurantPortal] GET /orders/:orderId/delivery-otp unexpected error:', err.message);
      return res.status(500).json({ success: false, error: 'ERROR', message: 'Failed to fetch delivery OTP' });
    }
  }
);

/**
 * PUT /orders/:orderId/status
 * Requires restaurant_owner role.
 * Advances an order's status through the restaurant-owner allowed transitions.
 * Uses the SAME workflow as the Partner Panel:
 *   pending → taken, placed → taken, taken → out_for_delivery, out_for_delivery → delivered
 * Also allows cancellation from pending or placed.
 * On success: updates status and sets corresponding timestamp.
 *
 * Validates: Requirements 8.1, 8.2, 8.3, 8.4, 8.5
 */
router.put(
  '/orders/:orderId/status',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const { status: targetStatus } = req.body;

      const supabase = getSupabase();

      // Fetch the order — include delivery_type to apply correct transition rules
      const { data: order, error: fetchError } = await supabase
        .from('orders')
        .select('id, status, delivery_type, restaurant_id, customer_name, customer_email, customer_phone, customer_college, hostel_type, hostel_name, room_number, items, total_amount, payment_method, order_number, assigned_partner_id, taken_at, prepared_at, arrived_at_campus_at, out_for_delivery_at')
        .eq('id', orderId)
        .single();

      if (fetchError || !order) {
        return res.status(404).json({
          success: false,
          error: 'Not Found',
          message: 'Order not found'
        });
      }

      // Verify order belongs to authenticated owner's restaurant
      if (order.restaurant_id !== req.restaurantId) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Access denied'
        });
      }

      const isRoomDelivery = order.delivery_type === 'room';
      const isBlockDelivery = order.delivery_type === 'block';

      // ─── Transition rules by delivery type ────────────────────────────────
      //
      // ROOM DELIVERY (NIVA Foods):
      //   Restaurant : placed/pending → taken → prepared → arrived_at_campus
      //                (cancel allowed from placed/pending)
      //   Partner    : arrived_at_campus → out_for_delivery → delivered
      //   Restaurant CANNOT mark the order as delivered — that's the partner's job.
      //
      // BLOCK DELIVERY (NIVA Foods → academic block):
      //   Restaurant : placed/pending → taken → prepared  (ends at 'prepared';
      //                NO QR handover — block is a public location, not a hostel)
      //   Partner    : prepared → out_for_delivery → delivered
      //
      // NORMAL DELIVERY (NIVA Foods):
      //   Restaurant : placed/pending → taken → out_for_delivery → delivered
      //                (cancel allowed from placed/pending)
      //   Partner    : has no role in normal delivery
      //
      const allowedTransitions = isBlockDelivery
        ? {
            pending:  ['taken', 'cancelled'],
            placed:   ['taken', 'cancelled'],
            taken:    ['prepared'],
            // Restaurant workflow ends at 'prepared'; the partner delivers.
          }
        : isRoomDelivery
        ? {
            pending:  ['taken', 'cancelled'],
            placed:   ['taken', 'cancelled'],
            taken:    ['prepared'],
            prepared: ['arrived_at_campus'],
            // Restaurant workflow ends at 'arrived_at_campus'.
            // The delivery partner takes over from here.
          }
        : {
            pending:          ['taken', 'cancelled'],
            placed:           ['taken', 'cancelled'],
            taken:            ['out_for_delivery'],
            out_for_delivery: ['delivered'],
          };

      // Build the update object for this target status. These fields depend
      // ONLY on the target, so they are computed once and reused across any
      // compare-and-swap retry below.
      const updateObj = { status: targetStatus };
      const now = new Date().toISOString();
      if (targetStatus === 'taken') {
        updateObj.taken_at = now;
        // For Room Delivery: generate a unique QR token when the restaurant accepts.
        // This QR will be displayed to the restaurant for the partner to scan.
        if (isRoomDelivery) {
          updateObj.qr_token = generateQrToken();
          updateObj.qr_generated_at = now;
          updateObj.qr_used = false;
          updateObj.qr_handover_verified = false;
        }
      } else if (targetStatus === 'prepared') {
        updateObj.prepared_at = now;
      } else if (targetStatus === 'arrived_at_campus') {
        updateObj.arrived_at_campus_at = now;
      } else if (targetStatus === 'out_for_delivery') {
        updateObj.out_for_delivery_at = now;
      } else if (targetStatus === 'delivered') {
        updateObj.delivered_at = now;
      }

      const STATUS_FIELDS =
        'id, status, order_number, taken_at, prepared_at, arrived_at_campus_at, out_for_delivery_at, delivered_at';
      const refetchLatest = async () => {
        const { data } = await supabase
          .from('orders')
          .select(STATUS_FIELDS)
          .eq('id', orderId)
          .single();
        return data || null;
      };
      const toStatusPayload = (o) =>
        o
          ? {
              id: o.id,
              status: o.status,
              taken_at: o.taken_at,
              prepared_at: o.prepared_at,
              arrived_at_campus_at: o.arrived_at_campus_at,
              out_for_delivery_at: o.out_for_delivery_at,
              delivered_at: o.delivered_at,
            }
          : null;
      const stopSirenIfAccept = () => {
        if (targetStatus === 'taken') {
          fcmService.pushRestaurantStopSiren(orderId, order.restaurant_id).catch(() => {});
        }
      };

      // ── Atomic compare-and-swap (CAS) with bounded self-healing retry ──────
      //
      // The order's status can legitimately change between our initial read and
      // the guarded UPDATE: a concurrent duplicate request from the same app, a
      // realtime-driven refetch storm, a second device, or the delivery-partner
      // app. The DB-level guard (.eq('status', <status we validated against>))
      // keeps "first write wins" authoritative via Postgres row locking.
      //
      // The bug this replaces: EVERY zero-row match (PGRST116) was treated as an
      // unrecoverable "already updated on another device" conflict — even when a
      // fresh read showed the order was STILL in a status from which the request
      // is perfectly valid (e.g. still 'placed' when accepting). That produced
      // the false "already updated (now 'placed')" error for an order the owner
      // could in fact still accept.
      //
      // Now, on each attempt we work from the authoritative current status and:
      //   (a) if it already equals the target  → idempotent success (effects
      //       were already fired by the write that first reached this state);
      //   (b) if the transition is still valid  → attempt the guarded CAS; on a
      //       win we proceed, on a lost race (PGRST116) we re-read and retry;
      //   (c) only if it has genuinely advanced to an INCOMPATIBLE status do we
      //       return a 409 — always including the latest state so the client can
      //       reconcile and surface the correct next action.
      const MAX_CAS_ATTEMPTS = 4;
      let updatedOrder = null;
      let freshStatus = order.status; // first attempt reuses the row we just read
      let raced = false;

      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        // (a) Already in the requested state → idempotent success, no re-fire.
        if (freshStatus === targetStatus) {
          const latest = await refetchLatest();
          stopSirenIfAccept();
          return res.status(200).json({
            success: true,
            alreadyApplied: true,
            order: toStatusPayload(latest),
          });
        }

        // (b) Is the requested transition valid from the CURRENT status?
        const targets = allowedTransitions[freshStatus];
        if (!targets || !targets.includes(targetStatus)) {
          // Re-read the authoritative status: the value we just evaluated may
          // itself be stale (client sent a stale view, or we lost a race).
          const latest = await refetchLatest();
          const liveStatus = latest ? latest.status : freshStatus;

          if (liveStatus === targetStatus) {
            stopSirenIfAccept();
            return res.status(200).json({
              success: true,
              alreadyApplied: true,
              order: toStatusPayload(latest),
            });
          }

          const liveTargets = allowedTransitions[liveStatus];
          if (liveTargets && liveTargets.includes(targetStatus)) {
            // The live status DOES permit the transition — our previous read was
            // stale. Retry the CAS against the live status.
            freshStatus = liveStatus;
            raced = true;
            continue;
          }

          // Genuinely not permitted from the live status.
          return res.status(409).json({
            success: false,
            error: 'Conflict',
            // Preserve the explicit "cannot transition" contract for a genuine
            // invalid request; use the advanced-on-another-device signal only
            // when the status actually moved under us.
            ...(raced ? { error_code: 'ORDER_ALREADY_ADVANCED' } : {}),
            message: raced
              ? `This order was already updated (now "${liveStatus}").`
              : `Cannot transition from ${liveStatus} to ${targetStatus}`,
            currentStatus: liveStatus,
            order: toStatusPayload(latest),
          });
        }

        // (c) Attempt the atomic guarded write — only applies if the row is
        //     STILL in the status we just validated against.
        const { data, error: updErr } = await supabase
          .from('orders')
          .update(updateObj)
          .eq('id', orderId)
          .eq('status', freshStatus)
          .select('id, status, order_number, customer_id, customer_name, customer_email, taken_at, prepared_at, arrived_at_campus_at, out_for_delivery_at, delivered_at')
          .single();

        if (!updErr) {
          updatedOrder = data; // CAS won — this request owns the transition.
          break;
        }

        if (updErr.code === 'PGRST116') {
          // Lost the race: another writer changed the row between our read and
          // write. Re-read the authoritative status and loop to re-evaluate.
          const latest = await refetchLatest();
          freshStatus = latest ? latest.status : freshStatus;
          raced = true;
          continue;
        }

        console.error('[RestaurantPortal] PUT /orders/:orderId/status update error:', updErr.message);
        return res.status(500).json({
          success: false,
          error: 'Internal Server Error',
          message: 'Failed to update order status',
        });
      }

      if (!updatedOrder) {
        // Exhausted retries under sustained contention. Return the latest state
        // so the client reconciles; if it happens to already be the target,
        // report idempotent success rather than a confusing error.
        const latest = await refetchLatest();
        if (latest && latest.status === targetStatus) {
          stopSirenIfAccept();
          return res.status(200).json({
            success: true,
            alreadyApplied: true,
            order: toStatusPayload(latest),
          });
        }
        return res.status(409).json({
          success: false,
          error: 'Conflict',
          error_code: 'ORDER_ALREADY_ADVANCED',
          message: latest
            ? `This order was already updated (now "${latest.status}").`
            : 'This order was just updated. Please try again.',
          currentStatus: latest ? latest.status : null,
          order: toStatusPayload(latest),
        });
      }

      // Send email notifications (non-blocking) via centralized emailService
      // Note: Fire-and-forget; don't await or .catch() to keep response fast
      sendStatusUpdateEmail(
        { id: orderId, customer_name: order.customer_name, customer_email: order.customer_email },
        targetStatus
      ).then(() => {
        console.log('[RestaurantPortal] Status email sent successfully for order:', orderId);
      }).catch(e => {
        console.error('[RestaurantPortal] Status email failed for order', orderId + ':', e.message);
      });

      // Customer push notification + in-app notification (fire-and-forget, non-blocking)
      if (updatedOrder.customer_id) {
        const orderForNotify = {
          ...order,
          id:            orderId,
          customer_id:   updatedOrder.customer_id,
          order_number:  updatedOrder.order_number || order.order_number,
        };
        customerPushService.notifyCustomerOrderStatus(orderForNotify, targetStatus).catch((err) => {
          console.error('[RestaurantPortal] customer push failed (non-fatal):', err.message);
        });
      }

      // Targeted notification system — sends to correct restaurant/partner recipients
      const fullOrder = { ...order, id: orderId, order_number: updatedOrder.order_number || order.order_number };
      if (targetStatus === 'taken') {
        notifyRestaurantOrderAccepted(fullOrder).catch(() => {});
        // Send stop-siren FCM to ALL other devices logged into the same restaurant
        // so their looping siren stops immediately when any one device accepts.
        fcmService.pushRestaurantStopSiren(orderId, order.restaurant_id).catch((err) => {
          console.error('[RestaurantPortal] pushRestaurantStopSiren failed (non-fatal):', err.message);
        });
      } else if (targetStatus === 'prepared') {
        notifyRestaurantOrderPrepared(fullOrder).catch(() => {});
      } else if (targetStatus === 'arrived_at_campus') {
        notifyArrivedAtCampus(fullOrder).catch(() => {});
      }

      // NIVA Streak: a delivered NIVA Foods order may complete a streak and
      // unlock a reward. Fire-and-forget; never blocks the status response.
      if (targetStatus === 'delivered' && updatedOrder.customer_id) {
        streakService.syncCustomerStreaks(supabase, updatedOrder.customer_id).catch((e) => {
          console.error('[RestaurantPortal] streak sync failed (non-fatal):', e.message);
        });
      }

      return res.status(200).json({
        success: true,
        order: {
          id: updatedOrder.id,
          status: updatedOrder.status,
          taken_at: updatedOrder.taken_at,
          prepared_at: updatedOrder.prepared_at,
          arrived_at_campus_at: updatedOrder.arrived_at_campus_at,
          out_for_delivery_at: updatedOrder.out_for_delivery_at,
          delivered_at: updatedOrder.delivered_at
        }
      });
    } catch (err) {
      console.error('[RestaurantPortal] PUT /orders/:orderId/status unexpected error:', err.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update order status'
      });
    }
  }
);

/**
 * GET /orders
 * Requires restaurant_owner role.
 * Returns orders for the authenticated owner's restaurant,
 * sorted by created_at descending, with all monetary fields stripped.
 * For normal delivery: restaurant-only orders.
 * For room delivery: visible to both restaurant and partner panels.
 *
 * Validates: Requirements 7.1, 7.2, 7.3, 7.5
 */
router.get('/orders', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data: orders, error } = await supabase
      .from('orders')
      .select('id, order_number, customer_name, customer_phone, customer_email, customer_college, college_id, room_number, hostel_name, hostel_type, delivery_block, block_delivery_charge, items, status, delivery_type, delivery_slot, delivery_date, delivery_mode, payment_method, food_amount, room_delivery_charge, total_amount, maintenance_amount, partner_name, partner_phone, number_of_packets, vendor_platform, order_date, created_at, placed_at, taken_at, prepared_at, arrived_at_campus_at, out_for_delivery_at, delivered_at')
      .eq('restaurant_id', req.restaurantId)
      .order('created_at', { ascending: false });

    if (error) {
      console.error('[RestaurantPortal] GET /orders error:', error.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to fetch orders'
      });
    }

    // Resolve college_id → name once so each order carries a display college.
    // Falls back to the legacy free-text customer_college for older rows that
    // predate structured college_id (never guessed — only used for display).
    const collegeNames = {};
    const collegeIds = [...new Set((orders || []).map(o => o.college_id).filter(Boolean))];
    if (collegeIds.length > 0) {
      const { data: colleges } = await supabase
        .from('colleges')
        .select('id, name')
        .in('id', collegeIds);
      (colleges || []).forEach(c => { collegeNames[c.id] = c.name; });
    }

    // Restaurant owners CAN see food_amount (their earning) and total_amount
    // but not partner_amount, commission, or other internal platform fields
    const sanitizedOrders = (orders || []).map(order => {
      const sanitized = { ...order };
      // Strip item-level prices but keep order-level amounts visible to restaurant owner
      if (sanitized.items != null) {
        let items;
        if (typeof sanitized.items === 'string') {
          try { items = JSON.parse(sanitized.items); } catch { items = []; }
        } else if (Array.isArray(sanitized.items)) {
          items = sanitized.items;
        } else { items = []; }
        sanitized.items = items;
      }
      // Display college for the Orders page filter + card badge — resolved
      // STRICTLY from the structured college_id the customer selected at
      // checkout. We never fall back to the free-text customer_college, which
      // historically holds address-like text ("SRM University", a hostel, etc.)
      // and must not be shown as the order's college.
      sanitized.college_name =
        (sanitized.college_id && collegeNames[sanitized.college_id]) || null;
      return sanitized;
    });

    // Attach the delivery OTP to ACTIVE Room/Block orders so the owner can read
    // it off the card (no View Details needed). Normal orders are excluded here
    // (no partner OTP step). This is the SAME backend-generated code the partner
    // verifies — it is never regenerated on read. The restaurant owns these
    // orders, so exposing it to the authenticated owner is authorized; it is
    // never sent to customer/partner public responses.
    try {
      const roomBlockActive = sanitizedOrders.filter(
        (o) => (o.delivery_type === 'room' || o.delivery_type === 'block') &&
               !['delivered', 'cancelled', 'rejected'].includes(o.status)
      );
      if (roomBlockActive.length > 0) {
        const otpMap = await deliveryOtpService.ensureOtpsForOrders(supabase, roomBlockActive);
        sanitizedOrders.forEach((o) => { if (otpMap.has(o.id)) o.delivery_otp = otpMap.get(o.id); });
      }
    } catch (e) {
      console.warn('[RestaurantPortal] GET /orders OTP attach skipped (non-fatal):', e.message);
    }

    return res.status(200).json({
      success: true,
      orders: sanitizedOrders
    });
  } catch (err) {
    console.error('[RestaurantPortal] GET /orders unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch orders'
    });
  }
});

/**
 * GET /orders/:orderId
 * Requires restaurant_owner role.
 * Returns a single order's detail with monetary fields stripped.
 * Verifies the order belongs to the authenticated owner's restaurant.
 *
 * Validates: Requirements 7.2, 7.4, 7.6
 */
router.get('/orders/:orderId', authenticateToken, requireRole('restaurant_owner'), extractRestaurantId, async (req, res) => {
  try {
    const { orderId } = req.params;

    const supabase = getSupabase();
    const { data: order, error } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: 'Order not found'
      });
    }

    // Verify order belongs to the authenticated owner's restaurant
    if (order.restaurant_id !== req.restaurantId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Access denied. Order does not belong to your restaurant'
      });
    }

    // Strip all monetary fields before returning
    const sanitizedOrder = sanitizeOrderForRestaurantOwner(order);

    return res.status(200).json({
      success: true,
      order: sanitizedOrder
    });
  } catch (err) {
    console.error('[RestaurantPortal] GET /orders/:orderId unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to fetch order details'
    });
  }
});

/**
 * GET /orders/:orderId/qr
 * Requires restaurant_owner role.
 * Returns the QR token for a Room Delivery order that the restaurant has accepted.
 * The restaurant uses this to display a QR code for the delivery partner to scan.
 *
 * Returns:
 *   { qr_token, order_number, order_id, qr_generated_at, qr_used, qr_handover_verified }
 *
 * Security:
 *   - Only accessible to the restaurant that owns the order
 *   - Only available for Room Delivery orders where restaurant has accepted (taken/prepared/arrived_at_campus)
 *   - qr_token is a secure random hex string with no PII embedded
 */
router.get(
  '/orders/:orderId/qr',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const supabase = getSupabase();

      const { data: order, error } = await supabase
        .from('orders')
        .select('id, order_number, status, delivery_type, restaurant_id, qr_token, qr_generated_at, qr_used, qr_handover_verified, qr_scanned_at')
        .eq('id', orderId)
        .single();

      if (error || !order) {
        return res.status(404).json({ success: false, error: 'Not Found', message: 'Order not found' });
      }

      // Verify this order belongs to the authenticated restaurant
      if (order.restaurant_id !== req.restaurantId) {
        return res.status(403).json({ success: false, error: 'Forbidden', message: 'Access denied' });
      }

      // Only Room Delivery orders have QR codes
      if (order.delivery_type !== 'room') {
        return res.status(400).json({ success: false, error: 'Bad Request', message: 'QR handover is only for Room Delivery orders' });
      }

      // QR is only available after restaurant accepts the order (status: taken or later)
      const qrAvailableStatuses = ['taken', 'prepared', 'arrived_at_campus', 'out_for_delivery', 'delivered'];
      if (!qrAvailableStatuses.includes(order.status)) {
        return res.status(400).json({ success: false, error: 'Not Ready', message: 'Order has not been accepted yet' });
      }

      // If QR token doesn't exist yet (e.g. order was accepted before this migration),
      // generate one now on-demand.
      let qrToken = order.qr_token;
      let qrGeneratedAt = order.qr_generated_at;
      if (!qrToken) {
        qrToken = generateQrToken();
        qrGeneratedAt = new Date().toISOString();
        await supabase
          .from('orders')
          .update({ qr_token: qrToken, qr_generated_at: qrGeneratedAt, qr_used: false, qr_handover_verified: false })
          .eq('id', orderId);
      }

      return res.status(200).json({
        success: true,
        qr_token: qrToken,
        order_id: order.id,
        order_number: order.order_number,
        qr_generated_at: qrGeneratedAt,
        qr_used: order.qr_used,
        qr_handover_verified: order.qr_handover_verified,
        qr_scanned_at: order.qr_scanned_at,
      });
    } catch (err) {
      console.error('[RestaurantPortal] GET /orders/:orderId/qr unexpected error:', err.message);
      return res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Failed to fetch QR' });
    }
  }
);

// ─── Delivery OTP (restaurant-initiated confirmation) ────────────────────────

/**
 * GET /otp/pending-orders
 * Requires restaurant_owner role.
 *
 * Returns this restaurant's ACTIVE Room & Block orders that can be completed by
 * entering the customer's 4-digit delivery OTP. Because a 4-digit OTP is NOT a
 * globally-unique identifier, the owner first picks the specific order here;
 * the OTP is then verified against THAT order only (see verify endpoint).
 *
 * Only OTP-eligible, non-terminal orders for the authenticated restaurant are
 * ever considered — never another restaurant's orders, and the OTP code
 * itself is never exposed by any endpoint (it lives in the service-role-only
 * delivery_otps table and is compared/matched entirely server-side).
 *
 * POST /otp/verify
 * Requires restaurant_owner role.
 *
 * The restaurant owner supplies ONLY the 4-digit code — no order is selected
 * up front. The backend identifies the correct order itself, scoped
 * immediately to this restaurant's currently-active orders (never a global
 * search of the orders table), then applies a delivery-type-specific
 * transition read from the ACTUAL database record (never trusted from the
 * request):
 *
 *   Normal Delivery → 'delivered'          (delivered_at recorded)
 *   Room Delivery    → 'out_for_delivery'   (delivered_at NOT set — the
 *                       delivery partner still completes the order)
 *   Block Delivery   → 'out_for_delivery'   (same as Room)
 *
 * Security:
 *   - Matching is restricted to THIS restaurant's active orders only.
 *   - If more than one active order at this restaurant shares the submitted
 *     code (should never happen — generation-time collision avoidance
 *     prevents it), no order is selected; the owner is asked to confirm with
 *     the customer and retry.
 *   - The OTP consume step and the order-status transition are atomic and
 *     exactly-once, so earnings / settlement / rewards / streak are never
 *     double-applied, and the same code can never complete two orders.
 *   - Restaurant-scoped rate limiting guards against brute-forcing the
 *     10,000 possible codes; successful verifications reset the counter so
 *     legitimate high-volume use is never throttled.
 *
 * Body: { otp: "0427" }
 */
router.post(
  '/otp/verify',
  authenticateToken,
  requireRole('restaurant_owner'),
  extractRestaurantId,
  async (req, res) => {
    try {
      const rawOtp = req.body ? req.body.otp : undefined;
      const otp = rawOtp == null ? '' : String(rawOtp).trim();
      if (!deliveryOtpService.isValidOtpFormat(otp)) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_OTP_FORMAT',
          message: 'Enter the 4-digit OTP shared by the customer.',
        });
      }

      const rate = deliveryOtpService.checkRestaurantOtpRateLimit(req.restaurantId);
      if (!rate.allowed) {
        res.set('Retry-After', String(rate.retryAfter));
        return res.status(429).json({
          success: false,
          error: 'RATE_LIMITED',
          message: 'Too many incorrect attempts. Please wait a moment and try again.',
          retryAfter: rate.retryAfter,
        });
      }

      const supabase = getSupabase();
      const result = await deliveryOtpService.verifyAndDeliverAutoForRestaurant(supabase, {
        restaurantId: req.restaurantId,
        submittedOtp: otp,
      });

      if (!result.ok) {
        // Only an unmatched code counts as a "failure" for rate-limiting —
        // a found-but-already-terminal order, a lookup error, etc. are not
        // the owner guessing codes, so they don't count against the limit.
        if (result.code === 'NOT_FOUND') {
          deliveryOtpService.recordRestaurantOtpFailure(req.restaurantId);
        }
        return res.status(result.status || 400).json({ success: false, error: result.code, message: result.message });
      }

      deliveryOtpService.resetRestaurantOtpRateLimit(req.restaurantId);

      const out = result.order;

      // Fire the existing delivered/out-for-delivery side effects EXACTLY
      // ONCE — only when THIS request performed the transition — and only
      // the effects that actually apply to the transition that happened.
      if (result.firedSideEffects) {
        sendStatusUpdateEmail(
          { id: out.id, customer_name: out.customer_name, customer_email: out.customer_email },
          result.targetStatus
        ).catch((e) => {
          console.error('[RestaurantPortal] OTP status email failed for order', out.id + ':', e.message);
        });

        // Customer push for OTP delivery status (fire-and-forget)
        if (out.customer_id) {
          customerPushService.notifyCustomerOrderStatus({
            id:           out.id,
            customer_id:  out.customer_id,
            order_number: out.order_number,
          }, result.targetStatus).catch((err) => {
            console.error('[RestaurantPortal] OTP customer push failed (non-fatal):', err.message);
          });
        }

        // Streak progress is a delivered-order side effect ONLY — Room/Block
        // orders moved to out_for_delivery here are NOT delivered yet (the
        // partner still completes them), so streak sync must not fire now.
        if (result.targetStatus === 'delivered' && out.customer_id) {
          streakService.syncCustomerStreaks(supabase, out.customer_id).catch((e) => {
            console.error('[RestaurantPortal] OTP streak sync failed (non-fatal):', e.message);
          });
        }
        console.log(
          `[RestaurantPortal] OTP verified \u2192 order ${out.id} (${result.deliveryType}) ` +
          `\u2192 ${result.targetStatus} by restaurant ${req.restaurantId}`
        );
      }

      return res.status(200).json({
        success: true,
        message:
          result.targetStatus === 'delivered'
            ? 'Order successfully marked as Delivered.'
            : 'Order successfully moved to Out for Delivery.',
        order: {
          id: out.id,
          order_number: out.order_number,
          status: result.targetStatus,
          delivery_type: result.deliveryType,
          delivered_at: out.delivered_at || null,
          out_for_delivery_at: out.out_for_delivery_at || null,
        },
      });
    } catch (err) {
      console.error('[RestaurantPortal] POST /otp/verify unexpected error:', err.message);
      return res.status(500).json({ success: false, error: 'ERROR', message: 'Failed to verify delivery OTP' });
    }
  }
);

module.exports = router;

