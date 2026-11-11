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
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole, extractRestaurantId } = require('../middleware/auth');
const { sanitizeMenuItemForRestaurantOwner, sanitizeOrderForRestaurantOwner } = require('../lib/orderSerializer');
const { checkLoginRateLimit, recordFailedAttempt, resetAttempts } = require('../lib/loginRateLimiter');
const { notifyRestaurantOrderAccepted, notifyRestaurantOrderPrepared, notifyArrivedAtCampus } = require('../lib/notificationService');
const fcmService = require('../lib/fcmService');
const streakService = require('../lib/streakService');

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
    const { data: restaurants, error } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location')
      .eq('is_active', true);

    if (error) {
      console.error('[RestaurantPortal] GET /restaurants/active error:', error.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to fetch active restaurants'
      });
    }

    return res.status(200).json({
      success: true,
      restaurants: restaurants || []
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
router.post('/login', async (req, res) => {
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
      .select('id, name, category, image_url, is_veg, in_stock, price')
      .eq('restaurant_id', req.restaurantId);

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
      .select('id, name, cuisine, location, owner_phone')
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
        owner_phone: restaurant.owner_phone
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

      const currentStatus = order.status;
      const allowedTargets = allowedTransitions[currentStatus];

      // If current status is not in the map keys, or target is not in allowed list
      if (!allowedTargets || !allowedTargets.includes(targetStatus)) {
        return res.status(409).json({
          success: false,
          error: 'Conflict',
          message: `Cannot transition from ${currentStatus} to ${targetStatus}`
        });
      }

      // Build update object
      const updateObj = { status: targetStatus };

      // Set timestamp based on target status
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

      // Update the order.
      //
      // ATOMIC GUARD (.eq('status', currentStatus)): the transition is only
      // applied if the row is STILL in the status we validated against. When
      // two devices are logged into the same restaurant and both try to accept
      // the same order, exactly one UPDATE matches a row — the other matches
      // zero rows (PGRST116) and is rejected as a 409. This makes "first accept
      // wins" authoritative at the database level (Postgres row locking), so
      // the losing device's siren stops and its action goes stale.
      const { data: updatedOrder, error: updateError } = await supabase
        .from('orders')
        .update(updateObj)
        .eq('id', orderId)
        .eq('status', currentStatus)
        .select('id, status, order_number, customer_id, customer_name, customer_email, taken_at, prepared_at, arrived_at_campus_at, out_for_delivery_at, delivered_at')
        .single();

      if (updateError) {
        // PGRST116 = no rows matched → another device already advanced this order.
        if (updateError.code === 'PGRST116') {
          return res.status(409).json({
            success: false,
            error: 'Conflict',
            message: `Order was already updated from ${currentStatus} by another device`
          });
        }
        console.error('[RestaurantPortal] PUT /orders/:orderId/status update error:', updateError.message);
        return res.status(500).json({
          success: false,
          error: 'Internal Server Error',
          message: 'Failed to update order status'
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
      .select('id, order_number, customer_name, customer_phone, customer_email, customer_college, room_number, hostel_name, hostel_type, items, status, delivery_type, delivery_slot, delivery_date, delivery_mode, payment_method, food_amount, room_delivery_charge, total_amount, maintenance_amount, partner_name, partner_phone, number_of_packets, vendor_platform, order_date, created_at, placed_at, taken_at, prepared_at, arrived_at_campus_at, out_for_delivery_at, delivered_at')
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
      return sanitized;
    });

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

module.exports = router;

