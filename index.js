const express = require('express');
const cors = require('cors');
const compression = require('compression');
const dotenv = require('dotenv');
const bodyParser = require('body-parser');
const { createClient } = require('@supabase/supabase-js');
const Razorpay = require('razorpay');
const { handleRazorpayWebhook } = require('./lib/paymentWebhookHandler');
const { handlePaymentVerify } = require('./lib/paymentVerifyHandler');
const { handlePaymentRecover } = require('./lib/paymentRecoverHandler');
const { handleReconcileCron, reconcileSingle } = require('./lib/paymentReconcileHandler');
const { recordPaymentIssue } = require('./lib/paymentAudit');
const { registerOrderPlacedNotifier } = require('./lib/orderNotify');
const { resolveRestaurantFromItems, resolveOrderStatusAndDeliveryType } = require('./lib/orderRestaurantResolver');
const { validateEmailCredentials, getTransporter } = require('./lib/emailService');
const { notifyNivaFoodsOrderPlaced, notifyNivaDeliveriesOrderPlaced } = require('./lib/notificationService');
const slotService = require('./lib/slotService');
const vendorCatalog = require('./lib/vendorCatalog');
const { applyCouponServerSide, recordRedemption } = require('./lib/couponRedemption');
const pricing = require('./lib/pricing');
const pricingConfig = require('./lib/pricingConfig');
const { normalizePhone, phoneQueryVariants, pickPhoneConflict } = require('./lib/phone');
const collegeAllocation = require('./lib/collegeAllocation');
const collegeMenu = require('./lib/collegeMenu');
const { createVendorRouter } = require('./routes/vendorRoutes');
const partnerOrdersRouter = require('./routes/partnerOrders');
const partnerManagementRouter = require('./routes/partnerManagement');
const adminPartnersRouter = require('./routes/adminPartners');
const restaurantPortalRouter = require('./routes/restaurantPortal');
const mobileRouter = require('./routes/mobile');
const adminRestaurantsRouter = require('./routes/adminRestaurants');
const adminCollegesRouter = require('./routes/adminColleges');
const adminAnalyticsRouter = require('./routes/adminAnalytics');
const deliveryAvailabilityRouter = require('./routes/deliveryAvailability');
const uploadRouter = require('./routes/upload');
const walletRouter = require('./routes/wallet');
const adminWalletRouter = require('./routes/adminWallet');
const walletService = require('./lib/walletService');
const deliveryOtpService = require('./lib/deliveryOtpService');
const streakRouter = require('./routes/streak');
const adminStreakRouter = require('./routes/adminStreak');
const heroBannerRouter = require('./routes/heroBanner');
const adminHeroBannerRouter = require('./routes/adminHeroBanner');
const adminNotificationsRouter = require('./routes/adminNotifications');
const adminCategoryImagesRouter = require('./routes/adminCategoryImages');
const adminBlockDeliveryRouter = require('./routes/adminBlockDelivery');
const adminPricingRouter = require('./routes/adminPricing');
const adminSlotsRouter = require('./routes/adminSlots');
const partnerSlotsRouter = require('./routes/partnerSlots');
const restaurantSlotsRouter = require('./routes/restaurantSlots');
const customerSlotsRouter = require('./routes/customerSlots');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
// Shared JWKS verifier — verifies current Supabase asymmetric (ES256/RS256)
// access tokens against the project's public signing keys. Reused here so the
// inline auth below supports asymmetric tokens, not just legacy HS256.
const { verifyWithJwks } = require('./middleware/auth');

dotenv.config();
// Local dev: .env.local overrides .env (use test keys without changing production values)
if (!process.env.VERCEL) {
  dotenv.config({ path: '.env.local', override: true });
}

const app = express();
const PORT = process.env.PORT || 5000;

// Security: shared, serverless-safe rate limiting (Upstash Redis when configured,
// per-instance in-memory fallback otherwise). Replaces the old in-memory-only
// limiter that did not work across Vercel instances. See lib/rateLimiter.js.
const { createRateLimiter, upstashEnabled } = require('./lib/rateLimiter');

// Global browsing tier — generous so normal customers are never throttled.
const rateLimitMiddleware = createRateLimiter({ bucket: 'global', limit: 300, windowMs: 60_000 });

// Strict tiers for sensitive, state-changing or abuse-prone endpoints.
const paymentLimiter = createRateLimiter({ bucket: 'payment', limit: 20, windowMs: 60_000 });
const orderLimiter   = createRateLimiter({ bucket: 'order',   limit: 20, windowMs: 60_000 });
const authLimiter    = createRateLimiter({ bucket: 'auth',    limit: 10, windowMs: 60_000 });

console.log(`[rateLimit] mode: ${upstashEnabled ? 'Upstash (distributed)' : 'in-memory (per-instance fallback)'}`);

// CORS Configuration — allowed origins are defined in lib/corsOrigins.js so
// they can be shared between the runtime middleware and the test suite.
const { allowedOrigins, isOriginAllowed } = require('./lib/corsOrigins');

const corsOptions = {
  origin: function (origin, callback) {
    if (isOriginAllowed(origin)) {
      callback(null, true);
    } else {
      console.warn('[CORS] Blocked origin:', origin);
      callback(new Error('Not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  credentials: true,
  optionsSuccessStatus: 200
};

// Security Headers Middleware
const securityHeaders = (req, res, next) => {
  // Prevent clickjacking
  res.setHeader('X-Frame-Options', 'DENY');
  // Prevent MIME type sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Enable XSS filter
  res.setHeader('X-XSS-Protection', '1; mode=block');
  // Referrer policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Content Security Policy
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://checkout.razorpay.com; frame-src https://api.razorpay.com https://checkout.razorpay.com;");
  next();
};

// Middleware
app.use(cors(corsOptions));
app.use(compression()); // Gzip compression - reduces response size by 60-80%
app.use(securityHeaders);
app.use(rateLimitMiddleware);

// RAW BODY for Razorpay webhooks � MUST be before express.json()
const WEBHOOK_PATHS = ['/api/payment/webhook', '/api/webhook/razorpay'];
function isWebhookPath(url = '') {
  const path = url.split('?')[0];
  return WEBHOOK_PATHS.includes(path);
}
WEBHOOK_PATHS.forEach((p) => {
  app.use(p, express.raw({ type: 'application/json' }));
});

app.use((req, res, next) => {
  if (isWebhookPath(req.originalUrl)) return next();
  bodyParser.json({ limit: '10kb' })(req, res, next);
});
app.use(bodyParser.urlencoded({ extended: true, limit: '10kb' }));

// Static asset caching - serve with 30-day browser cache
app.use(express.static('public', {
  maxAge: '30d',
  etag: true,
  lastModified: true,
  immutable: true
}));

// API response caching headers for GET product endpoints
app.use('/api/products', (req, res, next) => {
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'public, max-age=600, stale-while-revalidate=300');
  }
  next();
});

// Input Validation & Sanitization Helpers
const sanitizeString = (str) => {
  if (typeof str !== 'string') return '';
  return str.trim().replace(/<[^>]*>/g, '').substring(0, 500);
};

const validatePhone = (phone) => {
  if (!phone) return false;
  const cleanPhone = phone.replace(/\D/g, '');
  return cleanPhone.length === 10;
};

/**
 * Find a DIFFERENT customer that already owns `phone`. Thin DB wrapper around
 * the pure decision logic in lib/phone.js (pickPhoneConflict), which is unit
 * tested in lib/phone.test.js.
 *
 * This is the guard behind the "This phone number is already registered to
 * another account" error. The previous implementation had three defects that
 * locked legitimate users out of their OWN number:
 *   1. It compared the raw trimmed string, so +91/0-prefixed or spaced values
 *      both missed real duplicates AND produced false matches.
 *   2. It used .maybeSingle() on a query that can match MANY rows (the same
 *      human can accumulate several customers rows — a new OAuth uid, a legacy
 *      email row, a pre-migration row), throwing PGRST116.
 *   3. It treated the user's own stale/duplicate row as "another account",
 *      refusing to let them set their phone — the exact reported bug.
 *
 * @returns {Promise<{id:string,email:string|null}|null>} conflicting row or null
 */
async function findConflictingPhoneOwner({ phone, selfId, selfEmail }) {
  const variants = phoneQueryVariants(phone);
  if (variants.length === 0) return null;
  const orFilter = variants.map((v) => `phone.eq.${v}`).join(',');

  const { data: rows, error } = await supabase
    .from('customers')
    .select('id, email, phone')
    .or(orFilter);
  if (error || !Array.isArray(rows)) return null;

  return pickPhoneConflict(rows, { phone, selfId, selfEmail });
}

const validateEmail = (email) => {
  if (!email) return false;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email) && email.length <= 254;
};

const validateAmount = (amount) => {
  const num = Number(amount);
  return !isNaN(num) && num > 0 && num <= 10000000; // Max 1 lakh rupees
};

const validateUUID = (uuid) => {
  if (!uuid) return false;
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(uuid);
};

// Timing-safe hex compare to verify HMAC signatures without leaking timing information
function safeCompareHex(a, b) {
  try {
    if (!a || !b) return false;
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch (e) {
    // Fallback: if something goes wrong (non-hex input), use strict equality
    return a === b;
  }
}

// Handle favicon.ico requests
app.get('/favicon.ico', (req, res) => res.status(204).end());
// -- Lightweight liveness probe -----------------------------------------------
// GET /health -- does NOT require auth, does NOT query the database.
// Used by Azure Container Apps liveness/readiness probes and Docker HEALTHCHECK.
// A DB hiccup cannot mark the container unhealthy via this endpoint.
// Use GET /api/health for the full DB-backed readiness check.
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});


// Health check endpoint � minimal response, no internal details exposed
app.get('/api/health', async (req, res) => {
  try {
    const { error } = await supabase.from('customers').select('count').limit(1);
    if (error) {
      console.error('[HEALTH] Database check failed:', error.message);
      return res.status(500).json({ status: 'unhealthy' });
    }
    res.json({ status: 'healthy' });
  } catch (err) {
    console.error('[HEALTH] Unexpected error:', err.message);
    res.status(500).json({ status: 'error' });
  }
});

// Supabase Client
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

/**
 * Resolve the college an order belongs to, enforcing restaurant↔college
 * allocation server-side (never trusting the client blindly).
 *
 *   • NIVA Deliveries (no restaurant)         → the default campus (unchanged).
 *   • NIVA Foods, no collegeId supplied       → the restaurant's "home" college
 *     (lib/pricingConfig.getCollegeIdForRestaurant) — fully back-compatible with
 *     clients that predate college selection.
 *   • NIVA Foods, collegeId supplied          → MUST be an active allocation of
 *     this restaurant, else the order is rejected. This is what prevents a
 *     customer from ordering a restaurant that is not allocated to their college,
 *     and blocks new orders once an allocation is removed.
 *
 * Returns { ok:true, collegeId } or { ok:false, error, code }.
 */
async function resolveOrderCollegeId({ isRestaurantUUID, vendorId, requestedCollegeId }) {
  if (!isRestaurantUUID) {
    return { ok: true, collegeId: pricingConfig.DEFAULT_COLLEGE_ID };
  }
  const requested = requestedCollegeId && String(requestedCollegeId).trim()
    ? String(requestedCollegeId).trim()
    : null;
  if (!requested) {
    return { ok: true, collegeId: await pricingConfig.getCollegeIdForRestaurant(vendorId) };
  }
  const allowed = await collegeAllocation.isRestaurantAllocatedToCollege(supabase, vendorId, requested);
  if (!allowed) {
    return {
      ok: false,
      error: 'This restaurant is not available for the selected college.',
      code: 'RESTAURANT_NOT_IN_COLLEGE',
    };
  }
  return { ok: true, collegeId: requested };
}

// ========================================
// DEBUG: Order verification endpoint (protected by secret)
// ========================================
// DEBUG endpoints removed for security
// ========================================
// ========================================
// DELIVERY SLOT CONFIGURATION & VALIDATION
// ========================================
const DELIVERY_SLOTS = {
  SLOT_12_2: '12:00 PM - 2:00 PM',
  SLOT_630_9: '6:30 PM - 9:00 PM',
  INSTANT: 'Instant Delivery'
};

// The customer web/app sends 'Available Now' for instant delivery (current slot
// system); 'Instant Delivery' is the legacy label. Both mean "instant" and have
// no time-window restriction.
const INSTANT_SLOT_ALIASES = [DELIVERY_SLOTS.INSTANT, 'Available Now'];
const VALID_DELIVERY_SLOTS = [DELIVERY_SLOTS.SLOT_12_2, DELIVERY_SLOTS.SLOT_630_9, DELIVERY_SLOTS.INSTANT, 'Available Now'];

/**
 * Validate delivery slot.
 * For today's date: a slot is invalid if the current time has passed the slot's end time.
 * For future dates: both slots are always valid.
 *
 * Returns { valid: true } or { valid: false, message: '...' }
 */
const validateDeliverySlot = (deliverySlot, cartItems, deliveryDate, orderMode, slotInstanceId) => {
  // Scheduled college-slot orders carry a DYNAMIC, admin-defined slot label
  // (e.g. "12:00 PM – 1:00 PM"), NOT one of the two legacy labels. Their
  // validity — existence, active/enabled state, not-started, and capacity — is
  // enforced authoritatively by the DB trigger trg_orders_slot_guard via the
  // slot_instance_id. We defer to that trigger here instead of rejecting the
  // dynamic label with the legacy two-label check. (Fixes scheduled ordering
  // for both the website and the mobile app; the trigger remains the final
  // authority and rejects a disabled/started/full slot at the orders insert.)
  if (orderMode === 'scheduled' && slotInstanceId) {
    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return { valid: false, message: 'Cart is empty.' };
    }
    return { valid: true };
  }

  if (!deliverySlot || !VALID_DELIVERY_SLOTS.includes(deliverySlot)) {
    return { valid: false, message: 'Invalid delivery slot. Please select a valid slot.' };
  }

  if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
    return { valid: false, message: 'Cart is empty.' };
  }

  // Instant Delivery / Available Now has no time-window restriction — always
  // valid if the restaurant is online.
  if (INSTANT_SLOT_ALIASES.includes(deliverySlot)) {
    return { valid: true };
  }

  // For slot orders, check if the slot has expired for today's date
  const todayStr = new Date().toISOString().split('T')[0];
  const orderDate = deliveryDate ? String(deliveryDate).split('T')[0] : null;

  // Only apply time check for today's date
  if (!orderDate || orderDate === todayStr) {
    const now = new Date();
    const currentHour = now.getHours() + now.getMinutes() / 60;

    // 12:00 PM � 2:00 PM ? expires at 14:00 (2 PM)
    if (deliverySlot === DELIVERY_SLOTS.SLOT_12_2 && currentHour >= 14) {
      return { valid: false, message: 'The 12:00 PM � 2:00 PM slot has already passed for today. Please pick the evening slot or a future date.' };
    }
    // 6:30 PM � 9:00 PM ? expires at 21:00 (9 PM)
    if (deliverySlot === DELIVERY_SLOTS.SLOT_630_9 && currentHour >= 21) {
      return { valid: false, message: 'The 6:30 PM � 9:00 PM slot has already passed for today. Please pick a future date.' };
    }
  }

  return { valid: true };
};

/**
 * Validate delivery date is present and reasonable
 */
const validateDeliveryDate = (deliveryDate) => {
  if (!deliveryDate) {
    return { valid: false, message: 'Delivery date is required.' };
  }
  const date = new Date(deliveryDate);
  if (isNaN(date.getTime())) {
    return { valid: false, message: 'Invalid delivery date.' };
  }
  return { valid: true };
};

// ========================================
// PRODUCT CATALOG - SERVER-SIDE PRICE SOURCE
// ========================================
// This is the authoritative price list. All prices MUST come from here.
// If a product is not in this catalog, it cannot be purchased.
// Prices are in INR (Indian Rupees).

/**
 * Database-driven product lookup functions
 * All products now come from the menu_items table
 * Hardcoded PRODUCT_CATALOG has been removed (see migration script for legacy data)
 */
const getProductFromCatalog = async (productId, productType, vendorId) =>
  vendorCatalog.getProductFromCatalog(productId, vendorId, supabase);

const getProductByName = async (name, vendorId) =>
  vendorCatalog.getProductByName(name, vendorId, supabase);

// ========================================
// PRODUCT CATEGORIES
// ========================================

/**
 * Standard product categories for categorization and filtering
 * All menu items MUST use one of these predefined categories
 * Used for admin validation and customer UI filtering
 */
const VALID_CATEGORIES = [
  'Starters',
  'Biryani',
  'Noodles',
  'Fried Rice',
  'Manchurian',
  'Chinese',
  'South Indian',
  'North Indian',
  'Fast Food',
  'Beverages',
  'Desserts',
  'Most Selling'
];

/**
 * Validates that a category is in the standard list
 * @param {string} category - The category name to validate
 * @returns {boolean} - True if valid, false otherwise
 */
const validateCategory = (category) => {
  if (!category || typeof category !== 'string') {
    return false;
  }
  return VALID_CATEGORIES.includes(category.trim());
};

// ========================================
// SECURITY: AUTHENTICATION MIDDLEWARE
// ========================================

/**
 * Decode a Supabase JWT locally � no network call, no timeout.
 * If SUPABASE_JWT_SECRET is set in .env, verifies the HS256 signature.
 * Otherwise decodes without signature check but still enforces expiry.
 */
function decodeSupabaseJwt(token) {
  try {
    const jwtLib = require('jsonwebtoken');
    const secret = process.env.SUPABASE_JWT_SECRET;
    let payload;
    if (secret) {
      payload = jwtLib.verify(token, secret, { algorithms: ['HS256'] });
    } else {
      // SECURITY: without a secret we cannot verify the signature. Accepting an
      // unverified token lets an attacker forge any JWT (arbitrary sub + role).
      // FAIL CLOSED on the deployed backend (Vercel); local dev may decode-only
      // with a loud warning so the dev workflow is not blocked.
      if (process.env.VERCEL) {
        return { user: null, error: new Error('SUPABASE_JWT_SECRET not configured — refusing unverified token') };
      }
      if (!decodeSupabaseJwt._warned) {
        decodeSupabaseJwt._warned = true;
        console.warn('[auth] SUPABASE_JWT_SECRET is NOT set — decoding JWTs WITHOUT signature verification (insecure; local dev only). Set SUPABASE_JWT_SECRET before deploying.');
      }
      payload = jwtLib.decode(token);
      if (!payload) return { user: null, error: new Error('Malformed JWT') };
      if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
        return { user: null, error: new Error('JWT expired') };
      }
    }
    const user = {
      id:            payload.sub,
      email:         payload.email         || null,
      phone:         payload.phone         || null,
      role:          payload.role          || null,
      user_metadata: payload.user_metadata || {},
      app_metadata:  payload.app_metadata  || {},
    };
    return { user, error: null };
  } catch (err) {
    return { user: null, error: err };
  }
}

/**
 * CRITICAL: Authentication Middleware
 * Verifies Supabase JWT tokens from Authorization header
 * DENY-BY-DEFAULT: All requests without valid tokens are rejected
 */
const authenticateToken = async (req, res, next) => {
  try {
    // Extract token from Authorization header
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ 
        success: false, 
        error: 'Unauthorized', 
        message: 'No authentication token provided' 
      });
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Choose verification by token `alg`:
    //   • ES256 / RS256 (current Supabase tokens) → JWKS public-key verify.
    //   • HS256 (legacy shared secret / API keys)  → local verify.
    const jwtLib = require('jsonwebtoken');
    const decoded = jwtLib.decode(token, { complete: true });
    const alg = decoded && decoded.header && decoded.header.alg;

    let user, error;
    if (alg && alg !== 'HS256') {
      ({ user, error } = await verifyWithJwks(token, decoded.header));
    } else {
      ({ user, error } = decodeSupabaseJwt(token));
    }

    if (error || !user || !user.id) {
      return res.status(401).json({ 
        success: false, 
        error: 'Unauthorized', 
        message: 'Invalid or expired token' 
      });
    }

    // Attach verified user to request object
    req.user = user;
    next();
  } catch (error) {
    console.error('Authentication error:', error);
    return res.status(401).json({ 
      success: false, 
      error: 'Unauthorized', 
      message: 'Authentication failed' 
    });
  }
};

/**
 * CRITICAL: Role-Based Authorization Middleware
 * Verifies user role from Supabase user metadata
 * MUST be used after authenticateToken
 */
const requireRole = (...allowedRoles) => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ 
          success: false, 
          error: 'Unauthorized', 
          message: 'Authentication required' 
        });
      }

      // SECURITY: authorization role from app_metadata ONLY (service-role-set).
      // user_metadata is user-writable and must never grant privileges.
      const userRole = req.user.app_metadata?.role;

      if (!userRole) {
        return res.status(403).json({ 
          success: false, 
          error: 'Forbidden', 
          message: 'User role not configured' 
        });
      }

      // Check if user has required role
      if (!allowedRoles.includes(userRole)) {
        return res.status(403).json({ 
          success: false, 
          error: 'Forbidden', 
          message: `Access denied. Required role: ${allowedRoles.join(' or ')}` 
        });
      }

      // Attach role to request for downstream use
      req.userRole = userRole;
      next();
    } catch (error) {
      console.error('Authorization error:', error);
      return res.status(403).json({ 
        success: false, 
        error: 'Forbidden', 
        message: 'Authorization failed' 
      });
    }
  };
};

/**
 * CRITICAL: Customer Order Access Control
 * Ensures customers can ONLY access their own orders
 */
const requireOwnOrder = async (req, res, next) => {
  try {
    const customerId = req.params.customerId || req.body.customerId;
    
    // Role from app_metadata ONLY (user_metadata is user-writable). Customers
    // have no role claim and fall through to the ownership check below.
    const userRole = req.userRole || req.user?.app_metadata?.role;
    
    // Admin and Partner can access all orders
    if (userRole === 'admin' || userRole === 'partner') {
      req.userRole = userRole;
      return next();
    }

    // Customer can only access their own orders
    if (userRole === 'customer') {
      // Verify customer ID matches authenticated user
      if (customerId !== req.user.id) {
        return res.status(403).json({ 
          success: false, 
          error: 'Forbidden', 
          message: 'You can only access your own orders' 
        });
      }
      req.userRole = userRole;
      return next();
    }

    // If no role found, default to checking if user ID matches customer ID (for customers without role metadata)
    if (req.user && customerId === req.user.id) {
      req.userRole = 'customer';
      return next();
    }

    return res.status(403).json({ 
      success: false, 
      error: 'Forbidden', 
      message: 'Invalid user role or access denied' 
    });
  } catch (error) {
    console.error('Order access control error:', error);
    return res.status(403).json({ 
      success: false, 
      error: 'Forbidden', 
      message: 'Access control failed' 
    });
  }
};

// Email Credentials Validation
// Validate email credentials at startup before server starts
console.log('Initializing Email Service...');
try {
  validateEmailCredentials();
  console.log('? Email credentials validated');
} catch (error) {
  console.error('WARNING: Email configuration issue:', error.message);
  console.error('  ? Check EMAIL_USER and EMAIL_PASS in .env');
  console.error('  ? Email notifications will not work until configured.');
  // Do NOT exit � allow the server to run without email
}

// Razorpay Instance
// Always use the keys from .env � do NOT auto-swap to test keys based on hostname.
// Changing the key between order creation and checkout opening causes a 500 from Razorpay.
const razorpayKeyId = process.env.RAZORPAY_KEY_ID;
const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET;

console.log('Initializing Razorpay...');
const isLocalhost = !process.env.VERCEL && (process.env.NODE_ENV !== 'production');
console.log('Environment:', isLocalhost ? 'LOCALHOST' : 'PRODUCTION');

if (!razorpayKeyId || !razorpayKeySecret) {
  console.error('CRITICAL: Razorpay credentials not configured! Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env');
  console.error('  ? Payment features will not work until configured.');
}

const razorpay = new Razorpay({
  key_id: razorpayKeyId,
  key_secret: razorpayKeySecret
});

// ─── JWT verification status (loud, so a misconfigured deploy is obvious) ────
// Current Supabase projects sign user access tokens with ASYMMETRIC keys
// (ES256/RS256). Those are verified against the project's public JWKS
// (${SUPABASE_URL}/auth/v1/.well-known/jwks.json) and need NO shared secret —
// only SUPABASE_URL. SUPABASE_JWT_SECRET is still used for legacy HS256 tokens.
if (process.env.SUPABASE_URL) {
  console.log(`[auth] Asymmetric (ES256/RS256) verification ACTIVE via JWKS at ${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`);
} else {
  console.error('[auth] CRITICAL: SUPABASE_URL is NOT set — JWKS verification cannot run and asymmetric tokens will be REJECTED. Set SUPABASE_URL and redeploy.');
}
if (process.env.SUPABASE_JWT_SECRET) {
  console.log('[auth] Legacy HS256 verification ALSO active (SUPABASE_JWT_SECRET set).');
} else if (process.env.VERCEL) {
  console.warn('[auth] SUPABASE_JWT_SECRET not set — legacy HS256 tokens will be rejected (asymmetric tokens still work via JWKS).');
} else {
  console.warn('[auth] SUPABASE_JWT_SECRET not set — local dev HS256 decode-only (insecure; set it before relying on HS256).');
}

const razorpayMode = razorpayKeyId.startsWith('rzp_live_') ? 'LIVE' : 'TEST';
if (isLocalhost && razorpayMode === 'LIVE') {
  console.warn(
    '??  Localhost is using LIVE Razorpay keys. Add NIVA-Backend/.env.local with rzp_test_* keys (see .env.example).'
  );
}
console.log(`Razorpay initialized in ${razorpayMode} mode with key: ${razorpayKeyId.substring(0, 16)}...`);

app.use(
  '/api/vendors',
  createVendorRouter({ supabase, razorpay, razorpayKeyId })
);

// Common NIVA Footer for all emails - function to generate unique content per email
// Updated: Instagram + WhatsApp Channel + 8332929646
const getNivaEmailFooter = () => {
  const uniqueId = Date.now() + '-' + Math.random().toString(36).substr(2, 9);
  return `
              <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #E5E7EB;">
                <table width="100%" cellpadding="0" cellspacing="0" border="0" style="text-align: center;">
                  <tr>
                    <td style="padding: 15px 0;">
                      <p style="margin: 0 0 12px 0; font-size: 16px; color: #111827; font-weight: 700; letter-spacing: 0.5px;">NIVA</p>
                      <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 auto;">
                        <tr>
                          <td style="padding: 0 12px;">
                            <a href="https://www.instagram.com/niva2026.in/" style="text-decoration: none; display: inline-block;">
                              <img src="https://cdn-icons-png.flaticon.com/32/174/174855.png" alt="Instagram" width="24" height="24" style="display: block; border: 0;" />
                            </a>
                          </td>
                          <td style="padding: 0 12px;">
                            <a href="https://whatsapp.com/channel/0029VbCQhdxId7nKq0tZEf3v" style="text-decoration: none; display: inline-block;">
                              <img src="https://cdn-icons-png.flaticon.com/32/733/733585.png" alt="WhatsApp" width="24" height="24" style="display: block; border: 0;" />
                            </a>
                          </td>
                        </tr>
                      </table>
                      <p style="margin: 12px 0 4px 0; font-size: 12px; color: #9CA3AF;">
                        <a href="https://www.instagram.com/niva2026.in/" style="color: #6B7280; text-decoration: none;">Instagram</a>
                        &nbsp;&nbsp;&middot;&nbsp;&nbsp;
                        <a href="https://whatsapp.com/channel/0029VbCQhdxId7nKq0tZEf3v" style="color: #6B7280; text-decoration: none;">WhatsApp Channel</a>
                      </p>
                      <p style="margin: 8px 0 0 0; font-size: 12px; color: #9CA3AF;">
                        For any other queries: <strong style="color: #374151;">8332929646</strong>
                      </p>
                    </td>
                  </tr>
                </table>
              </div>
              <div style="display:none;font-size:0;line-height:0;max-height:0;overflow:hidden;opacity:0;">&#847; &#847; &#847; ${uniqueId}</div>`;
};
// Keep backward compat reference
const nivaEmailFooter = getNivaEmailFooter();

// Email HTML wrapper - generates complete HTML with inline styles (no <style> block)
// This prevents Gmail from clipping/trimming by reducing email size and avoiding repeated style blocks
const generateEmailHTML = (headerBg, headerTitle, headerSubtitle, bodyContent) => {
  const uid = Date.now() + '-' + Math.random().toString(36).substr(2, 9);
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0;">
<div style="max-width: 600px; margin: 0 auto; padding: 20px;">
<div style="background: ${headerBg}; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
<h1 style="margin: 0; font-size: 24px;">${headerTitle}</h1>
${headerSubtitle ? `<p style="margin: 5px 0 0 0; font-size: 14px;">${headerSubtitle}</p>` : ''}
</div>
<div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
${bodyContent}
${getNivaEmailFooter()}
</div>
</div>
<div style="display:none;font-size:0;line-height:0;max-height:0;overflow:hidden;opacity:0;">${uid}</div>
</body>
</html>`;
};

// Email Templates
const emailTemplates = {
  orderPlaced: {
    customer: (orderData) => ({
      subject: 'Your Order Has Been Placed Successfully | NIVA',
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Your Order Has Been Placed Successfully</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hi <strong>${orderData.customer_name}</strong>,</p>
              <p>Thank you for your order! We've successfully received your request and our team is preparing it.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">Order Details</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Order Date:</strong> ${new Date().toLocaleString('en-IN')}</p>
                <p><strong>Payment Method:</strong> ${orderData.payment_method || 'Online Payment'}</p>
                <p><strong>Delivery Address:</strong> ${orderData.customer_college || 'N/A'}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Order Summary</h3>
                ${orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: Rs. ${item.price}</span>
                  </div>
                `).join('')}
                <p style="margin-top: 15px; font-size: 16px;"><strong>Total Amount Paid: Rs. ${orderData.total_amount}</strong></p>
              </div>
              
              <p>We'll notify you once a delivery partner accepts your order.</p>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `New Order Placed | NIVA | #${orderData.orderId}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">New Order Placed</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>A new order has been placed.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">Customer &amp; Order Info</h3>
                <p><strong>Customer Name:</strong> ${orderData.customer_name}</p>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone || 'N/A'}</p>
                <p><strong>Address:</strong> ${orderData.customer_college || 'N/A'}</p>
                <p><strong>Payment:</strong> ${orderData.payment_method || 'Online Payment'}</p>
                <p><strong>Total:</strong> Rs. ${orderData.total_amount}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Items</h3>
                ${orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Qty: ${item.quantity} | Price: Rs. ${item.price} | Subtotal: Rs. ${item.price * item.quantity}</span>
                  </div>
                `).join('')}
              </div>
              
              <p><strong>Order Time:</strong> ${new Date().toLocaleString('en-IN')}</p>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: ` New Delivery Available - #${orderData.orderId} | NIVA`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">New Delivery Order Available</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hello,</p>
              <p>A new order is ready for delivery. Login to your partner dashboard to accept this order.</p>
              
              <div style="background-color: #D1FAE5; border-left: 4px solid #059669; padding: 15px; margin: 20px 0; border-radius: 5px;">
                <p style="margin: 0; font-weight: bold; color: #065F46;">First to accept gets the order!</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Order Summary</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Delivery Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Amount:</strong> Rs. ${orderData.total_amount}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Items to Deliver</h3>
                ${orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''} - Qty: ${item.quantity}
                  </div>
                `).join('')}
              </div>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    })
  },
  
  orderTaken: {
    customer: (orderData) => ({
      subject: 'Your Order is Confirmed & Being Prepared | NIVA',
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Order Confirmed &amp; Being Prepared</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hi <strong>${orderData.customer_name}</strong>,</p>
              <p><strong>Good news!</strong></p>
              <p>Your order <strong>#${orderData.orderId}</strong> has been accepted by our delivery partner and is now being prepared.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Items Ordered</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: Rs. ${item.price}</span>
                  </div>
                `).join('') : '<p>Order items confirmed</p>'}
              </div>
              
              <p>We'll notify you once your order is out for delivery.</p>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `Order Accepted by Partner | NIVA | #${orderData.orderId}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Order Accepted by Partner</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Order <strong>#${orderData.orderId}</strong> has been accepted by the delivery partner.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Order Info</h3>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone || 'N/A'}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Items</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Qty: ${item.quantity} | Price: Rs. ${item.price}</span>
                  </div>
                `).join('') : '<p>Order items confirmed</p>'}
              </div>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `Order #${orderData.orderId} Confirmed - Ready for Delivery | NIVA`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Order Accepted Successfully</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hello,</p>
              <p>You have successfully accepted this order. Please prepare for delivery.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0;">Delivery Details</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Customer Phone:</strong> ${orderData.customer_phone}</p>
                <p><strong>Amount to Collect:</strong> Rs. ${orderData.total_amount}</p>
              </div>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    })
  },
  
  orderOutForDelivery: {
    customer: (orderData) => ({
      subject: 'Your Order is Out for Delivery | NIVA',
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Your Order is Out for Delivery</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hi <strong>${orderData.customer_name}</strong>,</p>
              <p>Your order <strong>#${orderData.orderId}</strong> is now out for delivery.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Your Order</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 8px 0; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: Rs. ${item.price}</span>
                  </div>
                `).join('') : ''}
                <p style="margin-top: 10px;"><strong>Total: Rs. ${orderData.total_amount}</strong></p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">Delivery Address</h3>
                <p>${orderData.customer_college || 'Your registered address'}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">Contact Us</h3>
                <p> For Room Deliveries(Boys): <strong>9876027082</strong></p>
                <p>🍎 For Room Deliveries(Girls): <strong>9618263400</strong></p>
                <p> For Any Issues: <strong>9392178949</strong></p>
              </div>
              
              <p>Please keep your phone available.</p>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `Order Out for Delivery | NIVA | #${orderData.orderId}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Order Out for Delivery</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Order <strong>#${orderData.orderId}</strong> is out for delivery.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone || 'N/A'}</p>
                <p><strong>Address:</strong> ${orderData.customer_college || 'N/A'}</p>
              </div>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `Order #${orderData.orderId} - Out for Delivery | NIVA`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Delivery in Progress</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hello,</p>
              <p>Order marked as out for delivery. Safe travels!</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone}</p>
              </div>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    })
  },
  
  orderDelivered: {
    customer: (orderData) => ({
      subject: 'Your Order Has Been Delivered | NIVA',
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Your Order Has Been Delivered</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hi <strong>${orderData.customer_name}</strong>,</p>
              <p>Your order <strong>#${orderData.orderId}</strong> has been successfully delivered.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;"> Your Order</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 8px 0; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: Rs. ${item.price}</span>
                  </div>
                `).join('') : ''}
                <p style="margin-top: 10px;"><strong>Total: Rs. ${orderData.total_amount}</strong></p>
              </div>
              
              <p>We hope you enjoy your meal!</p>
              <p>If you loved your experience, we'd appreciate your review.</p>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `Order Delivered Successfully | NIVA | #${orderData.orderId}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Order Delivered Successfully</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Order <strong>#${orderData.orderId}</strong> has been delivered successfully.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone || 'N/A'}</p>
                <p><strong>Total:</strong> Rs. ${orderData.total_amount}</p>
              </div>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `Order #${orderData.orderId} - Delivery Completed | NIVA`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0; font-size: 24px;">NIVA</h1>
              <p style="margin: 5px 0 0 0; font-size: 14px;">Delivery Completed</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hello,</p>
              <p>Great job! You have successfully completed the delivery.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #059669;"> Delivery Summary</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Amount Collected:</strong> Rs. ${orderData.total_amount}</p>
                <p><strong>Completed At:</strong> ${new Date().toLocaleString('en-IN')}</p>
              </div>
              
              <p style="text-align: center; font-size: 18px;">Thank you for your excellent service!</p>
              
              ${getNivaEmailFooter()}
            </div>
          </div>
        </body>
        </html>
      `
    })
  }
};

// Helper function to send emails to customer ONLY
// Admin and partner notifications are handled by the targeted notificationService
async function sendEmailsToAll(templateType, orderData) {
  const templates = emailTemplates[templateType];
  const transporter = getTransporter();
  
  try {
    // Send to customer ONLY
    if (orderData.customer_email) {
      const customerEmail = templates.customer(orderData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: orderData.customer_email,
        subject: customerEmail.subject,
        html: customerEmail.html
      });
      console.log('[EMAIL] Customer email sent for ' + templateType);
    }
    // NOTE: Admin and partner emails are NOT sent from here.
    // They are routed by lib/notificationService.js to the correct recipients.
  } catch (error) {
    console.error('[EMAIL] Error sending customer email for ' + templateType + ':', error.message);
  }
}

registerOrderPlacedNotifier(async (order, meta = {}) => {
  try {
    // Skip sending notifications for duplicate order events.
    // Both the webhook handler and the verify handler call notifyOrderPlaced.
    // The duplicate flag is set when the order was already in the DB.
    if (meta.duplicate) {
      console.log('[NOTIFY] Skipping duplicate notification for order:', order.id);
      return;
    }

    // pushOnly: used by the verify "order already exists" safety-net path to
    // (re)send the FCM siren push without re-sending the customer email that the
    // webhook path already sent.
    if (!meta.pushOnly) {
      const items =
        typeof order.items === 'string' ? JSON.parse(order.items) : order.items || [];
      await sendEmailsToAll('orderPlaced', {
        orderId: String(order.id).slice(0, 8).toUpperCase(),
        customer_name: order.customer_name || 'Customer',
        customer_email: order.customer_email || '',
        customer_phone: order.customer_phone || '',
        customer_college: order.customer_college || '',
        total_amount: order.total_amount,
        items: Array.isArray(items) ? items : [],
        payment_method: order.payment_method || 'razorpay',
        partner_phone: 'Contact Soon',
        source: meta.source || 'payment',
      });
    }

    // Trigger targeted notification system (restaurant + partner based on routing).
    // AWAITED so the FCM push completes before the serverless function returns.
    if (order.restaurant_id) {
      // NIVA Foods order (Normal or Room Delivery)
      await notifyNivaFoodsOrderPlaced(order).catch(err => {
        console.error('[NOTIFY] notifyNivaFoodsOrderPlaced failed (non-fatal):', err.message);
      });
    } else if (order.delivery_type === 'room') {
      // NIVA Deliveries (external room delivery)
      await notifyNivaDeliveriesOrderPlaced(order).catch(err => {
        console.error('[NOTIFY] notifyNivaDeliveriesOrderPlaced failed (non-fatal):', err.message);
      });
    }
  } catch (e) {
    console.error('[NOTIFY] registerOrderPlacedNotifier:', e.message);
  }
});

// Routes

/**
 * CRITICAL: Customer profile ownership guard.
 * MUST run after authenticateToken (which attaches the verified req.user).
 *
 * - admin / partner roles may act on any customer (support / ops).
 * - every other authenticated user may ONLY act on their OWN customer record.
 *
 * The target id is read from req.params.id or req.body.id, but the
 * authenticated user id (req.user.id) is the single source of truth. A client
 * supplied id is only ever used to REJECT mismatches, never to grant access.
 */
const requireCustomerOwnership = (req, res, next) => {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Authentication required'
      });
    }

    // Role from app_metadata ONLY (user_metadata is user-writable → escalation).
    const role = req.user.app_metadata?.role || null;
    if (role === 'admin' || role === 'partner') {
      req.userRole = role;
      return next();
    }

    const targetId = req.params.id || (req.body && req.body.id) || null;

    // Routes without an explicit target id (e.g. upsert) derive the id from the
    // token inside the handler, so an absent target is allowed here.
    if (targetId && targetId !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'You can only access your own profile'
      });
    }

    return next();
  } catch (error) {
    console.error('Customer ownership check failed:', error.message);
    return res.status(403).json({
      success: false,
      error: 'Forbidden',
      message: 'Access control failed'
    });
  }
};

/**
 * Resolve the structured college_id from a customer-supplied college NAME or
 * explicit college_id, so customers.college_id becomes the authoritative,
 * machine-usable selection (the apps key all college-specific reads off it).
 *
 *  - An explicit, valid, ACTIVE college_id wins and also canonicalises the name.
 *  - Otherwise a name is matched case-insensitively to colleges.name; on a match
 *    we set college_id and store the canonical name; on NO match we keep the raw
 *    name and DO NOT touch college_id (so a stray value never clears a good id).
 *
 * Returns a patch object with any of { college, college_id } to merge in.
 */
async function resolveCollegeFields({ college, college_id } = {}) {
  const patch = {};
  if (college_id) {
    const { data } = await supabase
      .from('colleges').select('id, name, is_active').eq('id', college_id).maybeSingle();
    if (data && data.is_active) { patch.college_id = data.id; patch.college = data.name; return patch; }
  }
  if (college !== undefined) {
    patch.college = college; // keep what the client sent by default
    const name = String(college || '').trim();
    if (name) {
      const { data } = await supabase
        .from('colleges').select('id, name').ilike('name', name).maybeSingle();
      if (data) { patch.college = data.name; patch.college_id = data.id; }
    }
  }
  return patch;
}

// Create or update customer record (bypasses RLS using service key)
app.post('/api/customers/upsert', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { name, phone, college, gender } = req.body;
    // The authenticated user id (from the verified JWT) is the single source of
    // truth — an id supplied in the request body is never trusted on its own.
    const id = req.user.id;
    const email = req.body.email || req.user.email;

    console.log('[customers] upsert for authenticated user', id);
    
    if (!id || !email) {
      return res.status(400).json({ success: false, message: 'Missing required fields: id and email' });
    }
    
    // Check if supabase is initialized
    if (!supabase) {
      console.error('Supabase client not initialized');
      return res.status(500).json({ success: false, message: 'Database connection not available' });
    }

    // Validate gender if provided
    const VALID_GENDERS = ['male', 'female', 'other', 'prefer_not_to_say'];
    if (gender !== undefined && gender !== null && !VALID_GENDERS.includes(gender)) {
      return res.status(400).json({ success: false, message: 'Invalid gender value.' });
    }

    // Duplicate phone check (soft — no DB constraint, but prevents conflicts).
    // Ownership-aware + format-normalised so a user is never blocked from
    // setting a number that only their OWN duplicate/legacy row holds.
    if (phone && phone.trim() !== '') {
      const conflict = await findConflictingPhoneOwner({
        phone, selfId: id, selfEmail: email,
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          code: 'PHONE_IN_USE',
          message: 'This phone number is already registered to another account. If it is yours, sign in with that account; otherwise contact support to recover it.',
        });
      }
    }
    
    // ── Customer lookup: id first (PK — no duplicates), then email with LIMIT 1
    // ── NEVER use OR + maybeSingle() together: if two rows match the OR clause
    // ── (duplicate email under different UIDs from OAuth) Supabase throws
    // ── "Cannot coerce the result to a single JSON object" (PGRST116).
    let existing = null;
    {
      const { data, error: idErr } = await supabase
        .from('customers').select('*').eq('id', id).maybeSingle();
      if (idErr) {
        console.error('Error fetching customer by id:', idErr);
        return res.status(500).json({ success: false, message: 'Database query failed: ' + idErr.message });
      }
      existing = data ?? null;
    }
    // Not found by id → try by email, capped at 1 row to prevent multi-row ambiguity
    if (!existing && email) {
      const { data } = await supabase
        .from('customers').select('*').eq('email', email).limit(1).maybeSingle();
      existing = data ?? null;
    }
    
    let data, error;
    
    if (existing) {
      // Update existing record - preserve phone and college if not provided or empty
      const updateData = {
        name: name || existing.name || email.split('@')[0],
        email
      };
      
      // Only update phone if a non-empty value is provided. Store the
      // canonical 10-digit form so later duplicate checks compare apples to
      // apples regardless of how the client formatted it.
      if (phone && phone.trim() !== '') {
        updateData.phone = normalizePhone(phone) || phone.trim();
      }
      
      // Only update college if a non-empty value is provided. Resolve + persist
      // the structured college_id so the apps have an authoritative selection.
      if ((college && college.trim() !== '') || req.body.college_id) {
        const resolved = await resolveCollegeFields({ college, college_id: req.body.college_id });
        if (resolved.college !== undefined) updateData.college = resolved.college;
        if (resolved.college_id !== undefined) updateData.college_id = resolved.college_id;
      }

      // Only update gender if a valid value is provided
      if (gender !== undefined && gender !== null && VALID_GENDERS.includes(gender)) {
        updateData.gender = gender;
      }
      
      const updateResult = await supabase
        .from('customers')
        .update(updateData)
        .eq('id', existing.id)
        .select()
        .maybeSingle();   // .single() throws PGRST116 on 0 rows; maybeSingle never does
      
      data = updateResult.data;
      error = updateResult.error;
      // If maybeSingle returns null data without an error, the row just wasn't
      // found — treat it as a no-data upsert (this would be very unusual since
      // existing.id was just looked up above, but guard anyway).
      if (!error && !data) {
        error = { message: 'Customer record not found after update.' };
      }
    } else {
      // Insert new record. Upsert on the primary key makes this safe against
      // duplicate concurrent first-login calls (React StrictMode double-invoke
      // or a second browser tab) which would otherwise race into a duplicate
      // key error and surface as a 500.
      const resolvedNew = ((college && college.trim() !== '') || req.body.college_id)
        ? await resolveCollegeFields({ college, college_id: req.body.college_id })
        : {};
      const insertPayload = {
        id,
        name: name || email.split('@')[0],
        email,
        phone: phone ? (normalizePhone(phone) || String(phone).trim()) : '',
        college: resolvedNew.college !== undefined ? resolvedNew.college : (college || ''),
        ...(resolvedNew.college_id !== undefined ? { college_id: resolvedNew.college_id } : {}),
      };
      if (gender !== undefined && gender !== null && VALID_GENDERS.includes(gender)) {
        insertPayload.gender = gender;
      }
      const insertResult = await supabase
        .from('customers')
        .upsert([insertPayload], { onConflict: 'id' })
        .select()
        .maybeSingle();   // safe even if upsert returns 0 rows (DO NOTHING edge case)
      
      data = insertResult.data;
      error = insertResult.error;
      // Edge case: upsert with onConflict DO NOTHING can return 0 rows.
      // Fall back to a direct SELECT so we always return a real row.
      if (!error && !data) {
        const { data: fallback, error: selErr } = await supabase
          .from('customers').select('*').eq('id', id).maybeSingle();
        data = fallback;
        error = selErr ?? null;
      }
    }
    
    if (error) {
      console.error('Error upserting customer:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in customer upsert:', error);
    res.status(500).json({ success: false, message: 'Failed to create/update customer record' });
  }
});

// Update customer profile (bypasses RLS using service key)
app.put('/api/customers/update/:id', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, college, college_id, gender } = req.body;
    
    if (!id) {
      return res.status(400).json({ success: false, message: 'Missing customer ID' });
    }

    // Validate gender if provided
    const VALID_GENDERS = ['male', 'female', 'other', 'prefer_not_to_say'];
    if (gender !== undefined && gender !== null && !VALID_GENDERS.includes(gender)) {
      return res.status(400).json({ success: false, message: 'Invalid gender value.' });
    }

    // Duplicate phone check — ownership-aware + format-normalised. A user is
    // never blocked from claiming a number that only their OWN duplicate/legacy
    // row holds (same verified email); only a genuinely different account counts.
    if (phone !== undefined && phone !== null && phone.trim() !== '') {
      const conflict = await findConflictingPhoneOwner({
        phone, selfId: id, selfEmail: req.user.email,
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          code: 'PHONE_IN_USE',
          message: 'This phone number is already registered to another account. If it is yours, sign in with that account; otherwise contact support to recover it.',
        });
      }
    }
    
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    // Persist the canonical 10-digit form (empty string clears the number).
    if (phone !== undefined) updateData.phone = phone ? (normalizePhone(phone) || String(phone).trim()) : '';
    if (gender !== undefined && gender !== null && VALID_GENDERS.includes(gender)) {
      updateData.gender = gender;
    }
    // Resolve + persist the structured college_id so it is authoritative.
    if (college !== undefined || college_id !== undefined) {
      const resolved = await resolveCollegeFields({ college, college_id });
      if (resolved.college !== undefined) updateData.college = resolved.college;
      if (resolved.college_id !== undefined) updateData.college_id = resolved.college_id;
    }
    
    const { data, error } = await supabase
      .from('customers')
      .update(updateData)
      .eq('id', id)
      .select()
      .maybeSingle();   // was .single() — throws PGRST116 on 0 rows (column missing, row gone, etc.)
    
    if (error) {
      console.error('Error updating customer:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    
    if (!data) {
      // The WHERE clause matched 0 rows. Either the row doesn't exist, or the
      // UPDATE was blocked (e.g. a column in updateData doesn't exist in the DB
      // because migration 034 hasn't been run). Return a clear 404 so the client
      // can show a helpful message rather than the raw PostgREST error.
      return res.status(404).json({
        success: false,
        message: 'Customer record not found, or the update could not be applied. If you are saving gender, ensure migration 034 has been applied to your Supabase database.',
      });
    }
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in customer update:', error);
    res.status(500).json({ success: false, message: 'Failed to update customer record' });
  }
});

// Get customer by ID (bypasses RLS using service key)
app.get('/api/customers/:id', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { id } = req.params;
    
    if (!id) {
      return res.status(400).json({ success: false, message: 'Missing customer ID' });
    }
    
    const { data, error } = await supabase
      .from('customers')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    
    if (error) {
      console.error('Error fetching customer:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in customer fetch:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch customer record' });
  }
});

// ============================================================
// Saved Addresses � customer delivery addresses (saved_addresses)
// Uses the existing saved_addresses table. Service key bypasses RLS.
// ============================================================

// The saved_addresses table enforces a CHECK constraint on hostel_type
// (only 'boys' / 'girls' are allowed). Normalize whatever the client sends.
function normalizeHostelType(value) {
  if (!value) return null;
  const s = String(value).trim().toLowerCase();
  if (['boys', 'boy', 'male', 'men', 'm'].includes(s)) return 'boys';
  if (['girls', 'girl', 'female', 'women', 'f'].includes(s)) return 'girls';
  return s;
}

// List all saved addresses for a customer (default first, newest first)
app.get('/api/customers/:id/addresses', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ success: false, message: 'Missing customer ID' });

    const { data, error } = await supabase
      .from('saved_addresses')
      .select('*')
      .eq('customer_id', id)
      .order('is_default', { ascending: false })
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Error fetching saved addresses:', error);
      return res.status(500).json({ success: false, message: error.message });
    }

    res.json({ success: true, data: data || [] });
  } catch (error) {
    console.error('Error in saved addresses fetch:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch saved addresses' });
  }
});

// Create a new saved address (first address is always the default)
app.post('/api/customers/:id/addresses', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      label, college, hostelType, hostelName,
      roomNumber, landmark, deliveryNotes, isDefault,
      recipientName, recipientPhone, addressType
    } = req.body;

    if (!id) return res.status(400).json({ success: false, message: 'Missing customer ID' });
    if (!hostelName || !String(hostelName).trim()) {
      return res.status(400).json({ success: false, message: 'Hostel name is required' });
    }
    if (!roomNumber || !String(roomNumber).trim()) {
      return res.status(400).json({ success: false, message: 'Room number is required' });
    }

    // ── Ensure the parent customers row exists ───────────────────────────────
    // saved_addresses.customer_id has a FK to customers(id). A user who signed
    // in via Supabase Auth but whose customers row was never created (e.g. the
    // login-time /api/customers/upsert didn't run or failed) would otherwise hit
    // a foreign-key violation (Postgres 23503) here and get a 500. Create a
    // minimal row if it's missing — ON CONFLICT DO NOTHING so an existing
    // customer's name/phone/college is never overwritten.
    if (req.user?.email) {
      const { error: ensureErr } = await supabase
        .from('customers')
        .upsert(
          [{
            id,
            name: req.user.email.split('@')[0],
            email: req.user.email,
            phone: '',
            college: (college || '').trim() || '',
          }],
          { onConflict: 'id', ignoreDuplicates: true }
        );
      if (ensureErr) {
        console.warn('[addresses] ensure-customer upsert failed (continuing):', ensureErr.message);
      }
    }

    // First address for this customer is always made the default
    const { count, error: countError } = await supabase
      .from('saved_addresses')
      .select('id', { count: 'exact', head: true })
      .eq('customer_id', id);

    if (countError) {
      console.error('Error counting saved addresses:', countError);
      return res.status(500).json({ success: false, message: countError.message });
    }

    const isFirst = (count || 0) === 0;
    const makeDefault = isFirst || isDefault === true;

    // Only one default per customer
    if (makeDefault && !isFirst) {
      await supabase
        .from('saved_addresses')
        .update({ is_default: false })
        .eq('customer_id', id);
    }

    const { data, error } = await supabase
      .from('saved_addresses')
      .insert([{
        customer_id: id,
        label: (label || '').trim() || 'Home',
        college: (college || '').trim() || null,
        hostel_type: normalizeHostelType(hostelType),
        hostel_name: String(hostelName).trim(),
        room_number: String(roomNumber).trim(),
        landmark: (landmark || '').trim() || null,
        delivery_notes: (deliveryNotes || '').trim() || null,
        is_default: makeDefault,
        recipient_name: (recipientName || '').trim() || null,
        recipient_phone: (recipientPhone || '').trim() || null,
        address_type: addressType === 'other' ? 'other' : 'self'
      }])
      .select()
      .single();

    if (error) {
      console.error('Error creating saved address:', error);
      // Foreign-key violation: the customers row still doesn't exist (e.g. the
      // ensure step above couldn't create it). Return a clear, actionable error
      // instead of a raw 500 so the client can prompt a profile/login refresh.
      if (error.code === '23503') {
        return res.status(409).json({
          success: false,
          message: 'Your account setup is incomplete. Please reopen the app (or update your profile) and try adding the address again.',
          error_code: 'CUSTOMER_PROFILE_MISSING',
        });
      }
      // CHECK constraint (e.g. unexpected hostel_type / address_type value).
      if (error.code === '23514') {
        return res.status(400).json({
          success: false,
          message: 'Some address details are invalid. Please re-check hostel type and try again.',
          error_code: 'ADDRESS_INVALID',
        });
      }
      return res.status(500).json({ success: false, message: error.message });
    }

    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in saved address create:', error);
    res.status(500).json({ success: false, message: 'Failed to create saved address' });
  }
});

// Update an existing saved address
app.put('/api/customers/:id/addresses/:addressId', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { id, addressId } = req.params;
    const {
      label, college, hostelType, hostelName,
      roomNumber, landmark, deliveryNotes,
      recipientName, recipientPhone, addressType
    } = req.body;

    if (!id || !addressId) {
      return res.status(400).json({ success: false, message: 'Missing customer or address ID' });
    }

    const updateData = { updated_at: new Date().toISOString() };
    if (label !== undefined) updateData.label = (label || '').trim() || 'Home';
    if (college !== undefined) updateData.college = (college || '').trim() || null;
    if (hostelType !== undefined) updateData.hostel_type = normalizeHostelType(hostelType);
    if (hostelName !== undefined) updateData.hostel_name = String(hostelName).trim();
    if (roomNumber !== undefined) updateData.room_number = String(roomNumber).trim();
    if (landmark !== undefined) updateData.landmark = (landmark || '').trim() || null;
    if (deliveryNotes !== undefined) updateData.delivery_notes = (deliveryNotes || '').trim() || null;
    if (recipientName !== undefined) updateData.recipient_name = (recipientName || '').trim() || null;
    if (recipientPhone !== undefined) updateData.recipient_phone = (recipientPhone || '').trim() || null;
    if (addressType !== undefined) updateData.address_type = addressType === 'other' ? 'other' : 'self';

    const { data, error } = await supabase
      .from('saved_addresses')
      .update(updateData)
      .eq('id', addressId)
      .eq('customer_id', id)
      .select()
      .single();

    if (error) {
      console.error('Error updating saved address:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    if (!data) {
      return res.status(404).json({ success: false, message: 'Address not found' });
    }

    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in saved address update:', error);
    res.status(500).json({ success: false, message: 'Failed to update saved address' });
  }
});

// Set a saved address as the default
app.put('/api/customers/:id/addresses/:addressId/default', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { id, addressId } = req.params;
    if (!id || !addressId) {
      return res.status(400).json({ success: false, message: 'Missing customer or address ID' });
    }

    await supabase
      .from('saved_addresses')
      .update({ is_default: false })
      .eq('customer_id', id);

    const { data, error } = await supabase
      .from('saved_addresses')
      .update({ is_default: true, updated_at: new Date().toISOString() })
      .eq('id', addressId)
      .eq('customer_id', id)
      .select()
      .single();

    if (error) {
      console.error('Error setting default address:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    if (!data) {
      return res.status(404).json({ success: false, message: 'Address not found' });
    }

    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in set default address:', error);
    res.status(500).json({ success: false, message: 'Failed to set default address' });
  }
});

// Delete a saved address
app.delete('/api/customers/:id/addresses/:addressId', authenticateToken, requireCustomerOwnership, async (req, res) => {
  try {
    const { id, addressId } = req.params;
    if (!id || !addressId) {
      return res.status(400).json({ success: false, message: 'Missing customer or address ID' });
    }

    // Was this the default? If so we promote another address afterwards.
    const { data: target } = await supabase
      .from('saved_addresses')
      .select('is_default')
      .eq('id', addressId)
      .eq('customer_id', id)
      .maybeSingle();

    const { error } = await supabase
      .from('saved_addresses')
      .delete()
      .eq('id', addressId)
      .eq('customer_id', id);

    if (error) {
      console.error('Error deleting saved address:', error);
      return res.status(500).json({ success: false, message: error.message });
    }

    // Promote the most recent remaining address to default
    if (target?.is_default) {
      const { data: remaining } = await supabase
        .from('saved_addresses')
        .select('id')
        .eq('customer_id', id)
        .order('created_at', { ascending: false })
        .limit(1);

      if (remaining && remaining.length > 0) {
        await supabase
          .from('saved_addresses')
          .update({ is_default: true })
          .eq('id', remaining[0].id);
      }
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Error in saved address delete:', error);
    res.status(500).json({ success: false, message: 'Failed to delete saved address' });
  }
});

// Admin OTP Login via Email
app.post('/api/admin/send-otp', async (req, res) => {
  try {
    const { email } = req.body;
    
    // Verify admin email
    const adminEmail = process.env.ADMIN_EMAIL;
    if (email !== adminEmail) {
      return res.status(403).json({ success: false, message: 'Unauthorized email address' });
    }
    
    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000);
    
    // Store OTP in database with expiry (5 minutes)
    const { data, error } = await supabase
      .from('admin_otp')
      .insert([
        { 
          email: email, 
          otp: otp,
          expires_at: new Date(Date.now() + 5 * 60000).toISOString()
        }
      ]);
    
    if (error) throw error;
    
    // Send OTP via Email
    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: email,
      subject: 'Admin Login OTP - Fruit Bowl Delivery',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f4f4f4;">
          <div style="background-color: white; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
            <h2 style="color: #7c3aed; text-align: center; margin-bottom: 20px;">Admin Login OTP</h2>
            <p style="color: #333; font-size: 16px;">Your One-Time Password for admin login is:</p>
            <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; font-size: 36px; font-weight: bold; text-align: center; padding: 20px; border-radius: 8px; letter-spacing: 8px; margin: 30px 0;">
              ${otp}
            </div>
            <p style="color: #666; font-size: 14px; margin-top: 20px;"> This OTP is valid for <strong>5 minutes</strong> only.</p>
            <p style="color: #666; font-size: 14px;"> If you didn't request this OTP, please ignore this email.</p>
            <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">
            <p style="color: #999; font-size: 12px; text-align: center;">Fruit Bowl Delivery Admin System</p>
          </div>
        </div>
      `
    });
    
    console.log(`OTP sent to ${email}: ${otp}`);
    
    res.json({ success: true, message: 'OTP sent successfully to your email. Please check your inbox.' });
  } catch (error) {
    console.error('Error sending OTP:', error);
    res.status(500).json({ success: false, message: 'Failed to send OTP. Please try again.' });
  }
});

app.post('/api/admin/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    
    const { data, error } = await supabase
      .from('admin_otp')
      .select('*')
      .eq('email', email)
      .eq('otp', otp)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    
    if (error || !data) {
      return res.status(401).json({ success: false, message: 'Invalid or expired OTP' });
    }
    
    // Delete used OTP
    await supabase.from('admin_otp').delete().eq('id', data.id);
    
    res.json({ success: true, message: 'Login successful', role: 'admin' });
  } catch (error) {
    console.error('Error verifying OTP:', error);
    res.status(500).json({ success: false, message: 'Verification failed' });
  }
});

// NOTE: Legacy /api/partner/login endpoint removed.
// Partner authentication is now handled entirely through Supabase Auth.
// Partners log in at /dlv-q5n8t-auth using their phone@partner.com email + password.
// The JWT issued by Supabase is verified by authenticateToken middleware.

// ========================================
// PARTNER PROFILE & SLOT CONTROL APIs
// ========================================
// Get slot availability (Public - for customer checkout)
app.get('/api/slot-availability', async (req, res) => {
  try {
    // Get all active partners and their controls
    const { data: partners, error } = await supabase
      .from('partners')
      .select('lunch_slot_active, evening_slot_active, lunch_room_delivery_active, evening_room_delivery_active, fast_foods_active, biryani_active')
      .eq('active', true);

    if (error) throw error;

    let lunchSlotActive = true;
    let eveningSlotActive = true;
    let lunchRoomDeliveryActive = true;
    let eveningRoomDeliveryActive = true;
    let fastFoodsActive = true;
    let biryaniActive = true;

    if (partners && partners.length > 0) {
      lunchSlotActive = partners.some(p => p.lunch_slot_active !== false);
      eveningSlotActive = partners.some(p => p.evening_slot_active !== false);
      lunchRoomDeliveryActive = partners.some(p => p.lunch_room_delivery_active !== false);
      eveningRoomDeliveryActive = partners.some(p => p.evening_room_delivery_active !== false);
      fastFoodsActive = partners.some(p => p.fast_foods_active !== false);
      biryaniActive = partners.some(p => p.biryani_active !== false);
    }

    res.json({
      success: true,
      slots: {
        lunchSlotActive,
        eveningSlotActive,
        lunchRoomDeliveryActive,
        eveningRoomDeliveryActive
      },
      stock: {
        fastFoodsActive,
        biryaniActive
      }
    });
  } catch (error) {
    console.error('Error fetching slot availability:', error);
    res.json({
      success: true,
      slots: { lunchSlotActive: true, eveningSlotActive: true, lunchRoomDeliveryActive: true, eveningRoomDeliveryActive: true },
      stock: { fastFoodsActive: true, biryaniActive: true }
    });
  }
});

// Get all orders (Admin)
// SECURITY: CRITICAL - Protected - Only authenticated Admins can view all orders
app.get('/api/admin/orders', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    // Try with joins first (if foreign keys are configured)
    let data = null;
    let error = null;

    const joinResult = await supabase
      .from('orders')
      .select(`
        *,
        customers (name, email, phone, address),
        delivery_partners (name, phone)
      `)
      .order('created_at', { ascending: false });

    data = joinResult.data;
    error = joinResult.error;

    // Fallback: simple select without joins (if FK relationships don't exist)
    if (error) {
      console.warn('[ADMIN ORDERS] Join query failed, falling back to simple select:', error.message);
      const simpleResult = await supabase
        .from('orders')
        .select('*')
        .order('created_at', { ascending: false });

      data = simpleResult.data;
      error = simpleResult.error;
      if (error) throw error;
    }

    console.log(`[ADMIN ORDERS] Returning ${(data || []).length} orders`);
    res.json({ success: true, orders: data });
  } catch (error) {
    console.error('Error fetching admin orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
  }
});

// Get dashboard stats (Admin)
//chnaged the security
// SECURITY: Protected - Only authenticated Admins can view stats
app.get('/api/admin/stats', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { data: orders } = await supabase.from('orders').select('*');
    const { data: customers } = await supabase.from('customers').select('*');
    
    // Orders store the paid amount in `total_amount` (there is no `amount`
    // column). Summing the non-existent `order.amount` made admin revenue
    // always read 0. Use total_amount, tolerating string/null values.
    const totalRevenue = orders.reduce((sum, order) => sum + (Number(order.total_amount) || 0), 0);
    
    res.json({
      success: true,
      stats: {
        totalOrders: orders.length,
        totalCustomers: customers.length,
        totalRevenue
      }
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});


// Get partner deliveries
// SECURITY: Protected - Only authenticated Partners/Admins can view deliveries
app.get('/api/partner/deliveries', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    
    const { data, error } = await supabase
      .from('deliveries')
      .select(`
        *,
        orders (
          *,
          customers (name, email, phone, address)
        )
      `)
      .eq('delivery_date', today)
      .order('created_at', { ascending: false});
    
    if (error) throw error;
    
    res.json({ success: true, deliveries: data });
  } catch (error) {
    console.error('Error fetching deliveries:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
  }
});






// Update delivery status


// Update delivery status
// SECURITY: Protected - Only authenticated Partners/Admins can update delivery status
app.put('/api/partner/delivery/:id/status', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    
    const { data, error } = await supabase
      .from('deliveries')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select(`
        *,
        orders (
          customers (email, name)
        )
      `)
      .single();
    
    if (error) throw error;
    
    // Send email notification to customer
    const customer = data.orders?.customers;
    if (customer && customer.email && status === 'delivered') {
      const transporter = getTransporter();
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: customer.email,
        subject: 'Your Fruit Bowl Has Been Delivered!',
        html: `
          <h2>Delivery Completed</h2>
          <p>Hi ${customer.name},</p>
          <p>Your fruit bowl has been delivered successfully!</p>
          <p>Enjoy your fresh fruits. 🍎🍊🍌🍇🍓</p>
          <p>See you tomorrow!</p>
        `
      });
    }
    
    res.json({ success: true, delivery: data });
  } catch (error) {
    console.error('Error updating delivery:', error);
    res.status(500).json({ success: false, message: 'Failed to update delivery' });
  }
});

// Get daily menu
app.get('/api/menu/today', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    
    const { data, error } = await supabase
      .from('daily_menu')
      .select('*')
      .eq('date', today)
      .single();
    
    if (error && error.code !== 'PGRST116') throw error;
    
    res.json({ success: true, menu: data || null });
  } catch (error) {
    console.error('Error fetching menu:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch menu' });
  }
});

// Razorpay Routes

// Test Razorpay connection
app.get('/api/payment/test', async (req, res) => {
  try {
    if (!razorpayKeyId || !razorpayKeySecret) {
      return res.status(500).json({
        success: false,
        error: 'Razorpay credentials not configured'
      });
    }
    
    const mode = razorpayKeyId.startsWith('rzp_live_') ? 'LIVE' : 'TEST';
    
    res.json({
      success: true,
      message: 'Razorpay is configured',
      mode: mode,
      keyId: razorpayKeyId,
      keySecretSet: !!razorpayKeySecret,
      isLocalhost: isLocalhost
    });
  } catch (error) {
    console.error('Payment test error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * ============================================================================
 * SECURE PAYMENT ORDER CREATION
 * ============================================================================
 * 
 * SECURITY ARCHITECTURE:
 * 1. Frontend sends ONLY cart item IDs, product types, and quantities
 * 2. Backend fetches actual prices from Supabase database
 * 3. Backend calculates the total - client amount is NEVER trusted
 * 4. Razorpay order is created with server-calculated amount
 * 5. Pending order stored in DB with razorpay_order_id for verification
 * 
 * WHY THIS PREVENTS Rs. 1 MANIPULATION:
 * - The frontend cannot send a fake price
 * - All prices come from the database (source of truth)
 * - The razorpay_order_id is linked to the server-calculated amount
 * - Payment verification checks that paid amount matches order amount
 * ============================================================================
 */

// ============================================================================
// EXTERNAL ROOM DELIVERY (Swiggy/Zomato)
// ============================================================================
app.post('/api/orders/external-room-delivery', orderLimiter, async (req, res) => {
  try {
    const { 
      customerId, 
      hostelType, 
      hostelName, 
      roomNumber, 
      numberOfPackets, 
      vendorPlatform, 
      paymentMethod,
      foodAmount,
      vendorOrderType,
      description,
      codTax: frontendCodTax,
      penaltyFee: frontendPenaltyFee,
      recipientName,
      recipientPhone,
      college
    } = req.body;

    if (!customerId || !hostelType || !hostelName || !numberOfPackets || !vendorPlatform) {
      return res.status(400).json({ success: false, message: 'Missing required fields' });
    }

    // -- NIVA Deliveries charge tiers (server-authoritative, matches roomDeliveryUtils.js) --
    // Boys hostel: 1-2 packets ? ?15. Girls hostel: 1-2 packets ? ?20.
    // 3-4 ? ?30 (gender-neutral). 5-6 ? ?55. 7-8 ? ?59. 9+ ? ?69.
    // DO NOT trust client-provided delivery charge � always recalculate here.
    const hostelTypeNormalizedEarly = (hostelType === 'male' || hostelType === 'boys') ? 'boys' : 'girls';

    // -- NIVA Deliveries customer delivery charge: FLAT Rs.29, every hostel, every packet count --
    // (was packet-count-tiered Rs.15/20/30/55/59/69). DO NOT trust client-supplied charge.
    const serverCharge = pricing.getNivaDeliveriesCharge();

    // -- Delivery partner earning: UNCHANGED tiered structure. ------------------
    // Partner payouts are a separate business rule from the customer-facing
    // delivery charge and are explicitly preserved as-is (packet-count-tiered),
    // per the requirement not to alter partner payout calculations.
    const calculatePartnerEarning = (packets) => {
      const count = parseInt(packets) || 0;
      if (count <= 0) return 0;
      if (count <= 2) return hostelTypeNormalizedEarly === 'girls' ? 18 : 13;
      if (count <= 4) return 25;
      if (count <= 6) return 35;
      if (count <= 8) return 40;
      return 45;
    };
    const partnerAmount = calculatePartnerEarning(parseInt(numberOfPackets));

    // -- Legacy vendor cash-handling fee (UNCHANGED) -----------------------------
    // The customer does NOT pay the food/order amount to NIVA.
    // This pre-existing 2% fee is unrelated to the new prepaid/COD platform
    // charges below � it covers the delivery partner handling cash on NIVA's
    // behalf for an external vendor (Swiggy/Amazon/etc.) COD order.
    const penaltyFee = 0;
    const finalFoodAmount = (vendorOrderType === 'cod') ? (parseFloat(foodAmount) || 0) : 0;
    const codTax = (vendorOrderType === 'cod') ? Math.round(finalFoodAmount * 0.02) : 0;

    // -- NEW: prepaid / COD platform charges on the Rs.29 delivery base ---------
    // paymentMethod describes how the CUSTOMER pays NIVA for the delivery
    // service itself (independent of vendorOrderType, which describes the
    // underlying external vendor order's own payment status).
    const isPrepaidForNiva = paymentMethod === 'online';
    const prepaidCharge = isPrepaidForNiva
      ? pricing.calculatePrepaidCharge(serverCharge)
      : { percentAmount: 0, platformFee: 0 };
    const prepaidPercentCharge = prepaidCharge.percentAmount;
    const platformFee = prepaidCharge.platformFee;
    const codPercentCharge = isPrepaidForNiva ? 0 : pricing.calculateCodPercentCharge(serverCharge);

    const finalTotalAmount = serverCharge + codTax + penaltyFee + prepaidPercentCharge + platformFee + codPercentCharge;
    const maintenanceAmount = serverCharge - partnerAmount;

    if (serverCharge <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid packet count' });
    }

    // Get customer details
    const { data: customer, error: custError } = await supabase
      .from('customers')
      .select('*')
      .eq('id', customerId)
      .single();

    if (custError || !customer) {
      console.error('Customer lookup error:', custError?.message);
      return res.status(404).json({ success: false, message: 'Customer not found. Please ensure you are logged in.' });
    }

    // Use recipient details from the selected address, falling back to customer profile
    const orderRecipientName = (recipientName || '').trim() || customer.name;
    const orderRecipientPhone = (recipientPhone || '').trim() || customer.phone || '';
    const orderCollege = (college || '').trim() || customer.college || '';

    const hostelTypeNormalized = hostelTypeNormalizedEarly;
    const deliveryDesc = `${hostelName}${roomNumber ? ', Room ' + roomNumber : ''}${orderCollege ? ' - ' + orderCollege : ''} (${vendorPlatform})`;

    // ============================================================
    // ELIGIBILITY CHECK: At least one active+online+gender-matched partner must exist.
    // If none, reject immediately � do not create an unassignable order.
    // ============================================================
    const requiredPartnerGender = hostelTypeNormalized === 'boys' ? 'male' : 'female';
    const { data: eligiblePartners } = await supabase
      .from('partners')
      .select('id')
      .eq('active', true)
      .eq('is_online', true)
      .eq('gender', requiredPartnerGender)
      .limit(1);

    if (!eligiblePartners || eligiblePartners.length === 0) {
      const genderLabel = hostelTypeNormalized === 'boys' ? 'boy' : 'girl';
      return res.status(503).json({
        success: false,
        message: `No ${genderLabel} delivery partners available at this moment. Try Normal Delivery.`,
        error_code: 'NO_ROOM_DELIVERY_PARTNER',
        hostelType: hostelTypeNormalized,
      });
    }
    const orderItems = [{
      name: `Room Delivery (${vendorPlatform}) - ${hostelName}${roomNumber ? ', Room ' + roomNumber : ''} - ${vendorOrderType === 'cod' ? 'Partner Pays at Gate' : 'Prepaid on Vendor'}`,
      quantity: parseInt(numberOfPackets),
      price: serverCharge,
      type: 'room_delivery',
      foodAmount: finalFoodAmount,
      description: description || ''
    }];

    if (paymentMethod === 'online') {
      // --- ONLINE: Create Razorpay order and store in pending_orders ---
      const razorpayOptions = {
        amount: Math.round(finalTotalAmount * 100),
        currency: 'INR',
        receipt: `ext_del_${Date.now()}`,
        notes: {
          customer_id: customerId,
          hostel: hostelName,
          room: roomNumber || 'N/A',
          platform: vendorPlatform,
          packets: numberOfPackets
        }
      };

      let razorpayOrder;
      try {
        razorpayOrder = await razorpay.orders.create(razorpayOptions);
      } catch (rzpError) {
        console.error('Razorpay order creation error:', rzpError.message);
        return res.status(500).json({ success: false, message: 'Payment gateway error. Please try again.' });
      }

      // Store in pending_orders - the /api/payment/verify route reads from here
      const pendingSettlement = JSON.stringify({
        deliveryCharge: serverCharge,
        partnerAmount,
        websiteMaintenance: serverCharge - partnerAmount,
        penaltyFee,
        codTax,
        foodAmount: finalFoodAmount,
        vendor_platform: vendorPlatform,
        number_of_packets: parseInt(numberOfPackets),
        recipient_name: orderRecipientName,
        recipient_phone: orderRecipientPhone,
        recipient_college: orderCollege,
      });

      const basePendingRecord = {
        razorpay_order_id: razorpayOrder.id,
        customer_id: customerId,
        items: JSON.stringify(orderItems),
        original_amount: finalTotalAmount,
        discount_amount: 0,
        final_amount: finalTotalAmount,
        coupon_code: null,
        delivery_slot: 'External Room Delivery - ' + deliveryDesc,
        delivery_date: new Date().toISOString().split('T')[0],
        delivery_type: 'room',
        hostel_type: hostelTypeNormalized,
        hostel_name: hostelName,
        room_number: roomNumber || null,
        room_delivery_charge: serverCharge,
        food_amount: finalFoodAmount,
        order_id: null,
        cod_tax: codTax,
        penalty_fee: penaltyFee,
        gate_confirmation: false,
        partner_amount: partnerAmount,
        vendor_amount: 0,
        maintenance_amount: maintenanceAmount,
        prepaid_percent_charge: prepaidPercentCharge,
        platform_fee: platformFee,
        cod_percent_charge: codPercentCharge,
        pricing_version: pricing.PRICING_VERSION,
        settlement_breakdown: pendingSettlement,
        status: 'pending',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      };

      // Try with optional new columns first; fall back without them if not yet migrated
      let pending, pendingError;
      const pendingWithNewCols = { ...basePendingRecord, number_of_packets: parseInt(numberOfPackets), vendor_platform: vendorPlatform };
      ({ data: pending, error: pendingError } = await supabase.from('pending_orders').upsert(pendingWithNewCols, { onConflict: 'razorpay_order_id' }).select().single());

      if (pendingError && pendingError.code === 'PGRST204') {
        console.warn('[EXTERNAL-ORDER] number_of_packets/vendor_platform missing in pending_orders � run migration');
        ({ data: pending, error: pendingError } = await supabase.from('pending_orders').upsert(basePendingRecord, { onConflict: 'razorpay_order_id' }).select().single());
      }

      if (pendingError) {
        console.error('[EXTERNAL-ORDER] pending_orders failed:', pendingError.message);
        return res.status(500).json({
          success: false,
          message: 'Could not prepare payment. Please try again.',
          error_code: 'PENDING_ORDER_FAILED',
        });
      }

      console.log('External room delivery pending order created:', razorpayOrder.id, '| amount:', finalTotalAmount);

      return res.json({ 
        success: true, 
        orderId: pending?.id || null,
        razorpayOrderId: razorpayOrder.id,
        amount: razorpayOptions.amount,
        key: razorpayKeyId,
        customerName: customer.name,
        customerEmail: customer.email,
        customerPhone: customer.phone,
        customerCollege: customer.college,
        pricing: {
          deliveryCharge: serverCharge,
          prepaidPercentCharge,
          platformFee,
          vendorCodHandlingFee: codTax,
          finalAmount: finalTotalAmount,
        }
      });

    } else {
      // --- COD: collect NIVA's delivery service + COD charge ONLINE via Razorpay,
      //     then create the order only after verification
      //     (/api/payment/verify-external-room-delivery-cod). The external vendor
      //     food bill stays cash-to-partner (remaining_to_collect). This mirrors
      //     the NIVA Foods COD-advance flow, so an order is never placed unless
      //     the online payment succeeds first.
      const codRazorpayOptions = {
        amount: Math.round(finalTotalAmount * 100),
        currency: 'INR',
        receipt: `ext_cod_${Date.now()}`,
        notes: {
          customer_id: customerId,
          hostel: hostelName,
          room: roomNumber || 'N/A',
          platform: vendorPlatform,
          packets: numberOfPackets,
          type: 'external_cod',
        },
      };

      let codRazorpayOrder;
      try {
        codRazorpayOrder = await razorpay.orders.create(codRazorpayOptions);
      } catch (rzpError) {
        console.error('Razorpay order creation error (external COD):', rzpError.message);
        return res.status(500).json({ success: false, message: 'Payment gateway error. Please try again.' });
      }

      // settlement_breakdown carries everything needed to rebuild the order on
      // verify, so no data is lost even if optional columns are not yet migrated.
      const codSettlement = JSON.stringify({
        deliveryCharge: serverCharge,
        partnerAmount,
        websiteMaintenance: serverCharge - partnerAmount,
        penaltyFee,
        codTax,
        foodAmount: finalFoodAmount,
        vendor_platform: vendorPlatform,
        number_of_packets: parseInt(numberOfPackets),
        recipient_name: orderRecipientName,
        recipient_phone: orderRecipientPhone,
        recipient_college: orderCollege,
      });

      const baseCodPending = {
        razorpay_order_id: codRazorpayOrder.id,
        customer_id: customerId,
        items: JSON.stringify(orderItems),
        original_amount: finalTotalAmount,
        discount_amount: 0,
        // final_amount = what Razorpay collects = NIVA delivery charge + COD charge.
        final_amount: finalTotalAmount,
        coupon_code: null,
        delivery_slot: 'External Room Delivery - ' + deliveryDesc,
        delivery_date: new Date().toISOString().split('T')[0],
        delivery_type: 'room',
        hostel_type: hostelTypeNormalized,
        hostel_name: hostelName,
        room_number: roomNumber || null,
        room_delivery_charge: serverCharge,
        food_amount: finalFoodAmount,
        order_id: null,
        cod_tax: codTax,
        penalty_fee: penaltyFee,
        gate_confirmation: false,
        partner_amount: partnerAmount,
        vendor_amount: 0,
        maintenance_amount: maintenanceAmount,
        prepaid_percent_charge: prepaidPercentCharge,
        platform_fee: platformFee,
        cod_percent_charge: codPercentCharge,
        pricing_version: pricing.PRICING_VERSION,
        settlement_breakdown: codSettlement,
        payment_type: 'external_cod',
        status: 'pending',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      };

      let codPending, codPendingError;
      const codPendingWithNewCols = { ...baseCodPending, number_of_packets: parseInt(numberOfPackets), vendor_platform: vendorPlatform };
      ({ data: codPending, error: codPendingError } = await supabase.from('pending_orders').upsert(codPendingWithNewCols, { onConflict: 'razorpay_order_id' }).select().single());

      if (codPendingError && codPendingError.code === 'PGRST204') {
        ({ data: codPending, error: codPendingError } = await supabase.from('pending_orders').upsert(baseCodPending, { onConflict: 'razorpay_order_id' }).select().single());
      }

      if (codPendingError) {
        console.error('[EXTERNAL-COD] pending_orders failed:', codPendingError.message);
        return res.status(500).json({ success: false, message: 'Could not prepare payment. Please try again.', error_code: 'PENDING_ORDER_FAILED' });
      }

      console.log('[EXTERNAL-COD] pending created:', codRazorpayOrder.id, '| online charge:', finalTotalAmount, '| food cash at door:', finalFoodAmount);

      return res.json({
        success: true,
        orderId: codPending?.id || null,
        razorpayOrderId: codRazorpayOrder.id,
        amount: codRazorpayOptions.amount,
        key: razorpayKeyId,
        customerName: customer.name,
        customerEmail: customer.email,
        customerPhone: customer.phone,
        customerCollege: customer.college,
        pricing: {
          deliveryCharge: serverCharge,
          codPercentCharge,
          vendorCodHandlingFee: codTax,
          finalAmount: finalTotalAmount,
        },
      });
    }

  } catch (error) {
    console.error('Error creating external delivery order:', error.message);
    res.status(500).json({ success: false, message: 'Failed to create order. Please try again.' });
  }
});

// ============================================================================
// NIVA DELIVERIES COD: VERIFY ONLINE FEE & CREATE ORDER (Step 2 of 2)
// ============================================================================
// Called after the customer pays NIVA's delivery service + COD charge online via
// Razorpay (initiated by the COD branch of /api/orders/external-room-delivery).
// Verifies the signature + captured amount, then creates the room-delivery order
// from the pending_orders snapshot, preserving every settlement field. The
// external vendor's food bill stays cash-to-partner (remaining_to_collect).
// Idempotent by payment_id.
// ============================================================================
app.post('/api/payment/verify-external-room-delivery-cod', paymentLimiter, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment details.' });
    }
    if (!razorpayKeySecret) {
      return res.status(500).json({ success: false, message: 'Payment verification not configured.' });
    }

    // -- Step 1: Verify Razorpay HMAC signature -------------------------------
    const expectedSig = crypto
      .createHmac('sha256', razorpayKeySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    if (!safeCompareHex(expectedSig, razorpay_signature)) {
      console.error('[VERIFY-EXT-COD] Invalid signature for', razorpay_payment_id);
      return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
    }

    // -- Step 2: Idempotency — return existing order if already created -------
    const { data: existingOrder } = await supabase
      .from('orders')
      .select('*')
      .eq('payment_id', razorpay_payment_id)
      .maybeSingle();
    if (existingOrder) {
      await notifyNivaDeliveriesOrderPlaced(existingOrder).catch(() => {});
      return res.json({ success: true, message: 'Payment already verified', duplicate: true, orderId: existingOrder.id, order: existingOrder });
    }

    // -- Step 3: Confirm payment captured with Razorpay -----------------------
    let payment;
    try {
      payment = await razorpay.payments.fetch(razorpay_payment_id);
    } catch (e) {
      console.error('[VERIFY-EXT-COD] Razorpay fetch failed:', e.message);
      return res.status(500).json({ success: false, message: 'Could not verify payment with Razorpay.' });
    }
    if (payment.status !== 'captured' && payment.status !== 'authorized') {
      return res.status(400).json({ success: false, message: `Payment status: ${payment.status}. Please try again.`, status: payment.status });
    }

    // -- Step 4: Load pending_order (holds the full order snapshot) -----------
    const { data: pending, error: pendingErr } = await supabase
      .from('pending_orders')
      .select('*')
      .eq('razorpay_order_id', razorpay_order_id)
      .maybeSingle();
    if (pendingErr || !pending) {
      console.error('[VERIFY-EXT-COD] No pending_order for', razorpay_order_id);
      return res.status(404).json({ success: false, message: 'Order data not found. If money was deducted, please contact support.', payment_id: razorpay_payment_id });
    }
    if (pending.payment_type !== 'external_cod') {
      return res.status(400).json({ success: false, message: 'This endpoint only handles NIVA Deliveries COD payments.' });
    }

    // -- Step 5: Amount integrity check ---------------------------------------
    const expectedPaise = Math.round(Number(pending.final_amount) * 100);
    if (payment.amount !== expectedPaise) {
      console.error(`[VERIFY-EXT-COD] Amount mismatch: expected ${expectedPaise} got ${payment.amount}`);
      await supabase
        .from('pending_orders')
        .update({ status: 'amount_mismatch', updated_at: new Date().toISOString() })
        .eq('razorpay_order_id', razorpay_order_id);
      return res.status(400).json({ success: false, message: 'Payment amount mismatch.', error_code: 'AMOUNT_MISMATCH' });
    }

    // -- Step 6: Race-condition idempotency re-check --------------------------
    const { data: raceCheck } = await supabase
      .from('orders')
      .select('id')
      .eq('payment_id', razorpay_payment_id)
      .maybeSingle();
    if (raceCheck) {
      const { data: full } = await supabase.from('orders').select('*').eq('payment_id', razorpay_payment_id).maybeSingle();
      if (full) await notifyNivaDeliveriesOrderPlaced(full).catch(() => {});
      return res.json({ success: true, message: 'Payment already verified', duplicate: true, orderId: full?.id, order: full });
    }

    // -- Step 7: Rebuild the order from the pending snapshot ------------------
    let breakdown = {};
    try {
      breakdown = pending.settlement_breakdown
        ? (typeof pending.settlement_breakdown === 'string' ? JSON.parse(pending.settlement_breakdown) : pending.settlement_breakdown)
        : {};
    } catch { breakdown = {}; }

    let cust = {
      customer_name: breakdown.recipient_name || 'Customer',
      customer_email: '',
      customer_phone: breakdown.recipient_phone || '',
      customer_college: breakdown.recipient_college || '',
    };
    if (pending.customer_id) {
      const { data: c } = await supabase
        .from('customers')
        .select('name, email, phone, college')
        .eq('id', pending.customer_id)
        .maybeSingle();
      if (c) {
        cust.customer_email = c.email || '';
        if (!breakdown.recipient_name) cust.customer_name = c.name || 'Customer';
        if (!breakdown.recipient_phone) cust.customer_phone = c.phone || '';
        if (!breakdown.recipient_college) cust.customer_college = c.college || '';
      }
    }

    const foodBill = parseFloat(pending.food_amount) || 0;

    const baseOrderRecord = {
      customer_id: pending.customer_id || null,
      ...cust,
      items: typeof pending.items === 'string' ? pending.items : JSON.stringify(pending.items),
      // total_amount = NIVA's delivery service + COD charge (collected online now).
      total_amount: pending.final_amount,
      status: 'placed',
      order_date: new Date().toISOString(),
      placed_at: new Date().toISOString(),
      payment_method: 'cod',
      payment_id: razorpay_payment_id,
      razorpay_order_id: razorpay_order_id,
      webhook_verified: false,
      delivery_slot: pending.delivery_slot || 'External Room Delivery',
      delivery_date: pending.delivery_date || new Date().toISOString().split('T')[0],
      delivery_type: 'room',
      hostel_type: pending.hostel_type || null,
      hostel_name: pending.hostel_name || null,
      room_number: pending.room_number || null,
      room_delivery_charge: pending.room_delivery_charge || 0,
      food_amount: foodBill,
      cod_tax: parseFloat(pending.cod_tax) || 0,
      // COD-advance semantics: NIVA fee paid online, partner collects the vendor
      // food bill in cash at the door.
      cod_advance: pending.final_amount,
      remaining_to_collect: foodBill,
      penalty_fee: parseFloat(pending.penalty_fee) || 0,
      partner_amount: parseFloat(pending.partner_amount) || 0,
      vendor_amount: 0,
      maintenance_amount: parseFloat(pending.maintenance_amount) || 0,
      gate_confirmation: false,
      prepaid_percent_charge: parseFloat(pending.prepaid_percent_charge) || 0,
      platform_fee: parseFloat(pending.platform_fee) || 0,
      cod_percent_charge: parseFloat(pending.cod_percent_charge) || 0,
      pricing_version: pending.pricing_version || pricing.PRICING_VERSION,
      settlement_breakdown: typeof pending.settlement_breakdown === 'string'
        ? pending.settlement_breakdown
        : JSON.stringify(pending.settlement_breakdown || {}),
      is_subscription: false,
      delivery_dates: '[]',
    };

    // Insert with optional new columns; fall back without them if not migrated.
    let savedOrder, orderError;
    const withNewCols = {
      ...baseOrderRecord,
      number_of_packets: pending.number_of_packets || breakdown.number_of_packets || null,
      vendor_platform: pending.vendor_platform || breakdown.vendor_platform || null,
    };
    ({ data: savedOrder, error: orderError } = await supabase.from('orders').insert([withNewCols]).select().single());

    if (orderError && orderError.code === 'PGRST204') {
      ({ data: savedOrder, error: orderError } = await supabase.from('orders').insert([baseOrderRecord]).select().single());
    }

    if (orderError) {
      if (orderError.code === '23505') {
        const { data: dup } = await supabase.from('orders').select('*').eq('payment_id', razorpay_payment_id).maybeSingle();
        if (dup) return res.json({ success: true, message: 'Payment verified', duplicate: true, orderId: dup.id, order: dup });
      }
      console.error('[VERIFY-EXT-COD] Order insert error:', orderError.message, '|', orderError.details);
      return res.status(500).json({ success: false, message: 'Payment captured but order could not be saved. Please contact support.', payment_id: razorpay_payment_id });
    }

    await supabase
      .from('pending_orders')
      .update({ status: 'paid', payment_id: razorpay_payment_id, updated_at: new Date().toISOString() })
      .eq('razorpay_order_id', razorpay_order_id);

    console.log('[VERIFY-EXT-COD] COD delivery order created:', savedOrder.id, '| online:', pending.final_amount, '| food cash:', foodBill);

    // Notifications (same as the previous direct-COD path)
    const codItems = typeof savedOrder.items === 'string'
      ? (() => { try { return JSON.parse(savedOrder.items); } catch { return []; } })()
      : (savedOrder.items || []);
    sendEmailsToAll('orderPlaced', {
      orderId: String(savedOrder.id).slice(0, 8).toUpperCase(),
      customer_name: savedOrder.customer_name || 'Customer',
      customer_email: savedOrder.customer_email || '',
      customer_phone: savedOrder.customer_phone || '',
      customer_college: savedOrder.customer_college || '',
      total_amount: savedOrder.total_amount,
      items: codItems,
      payment_method: 'cod',
    }).catch(err => console.error('[NOTIFY] ext-cod customer email failed (non-fatal):', err.message));

    await notifyNivaDeliveriesOrderPlaced(savedOrder).catch(err =>
      console.error('[NOTIFY] ext-cod partner push failed (non-fatal):', err.message)
    );

    return res.json({ success: true, orderId: savedOrder.id, order: savedOrder });
  } catch (error) {
    console.error('[VERIFY-EXT-COD] Unexpected error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to verify payment. Please try again.' });
  }
});



// ============================================================================
// NIVA FOODS � COD ADVANCE: INITIATE (Step 1 of 2)
// ============================================================================
// Validates the cart server-side, calculates the COD advance, and creates a
// Razorpay order for ONLY the advance amount. The full food order is NOT yet
// created � it is created only after advance payment is verified (Step 2).
//
// COD ADVANCE RULE (final � NIVA Foods specific):
//   food_order_value <= 500  ->  advance = Rs.9  (flat)
//   food_order_value >  500  ->  advance = 3% of food_order_value
//   Calculation is based on food value ONLY � delivery fee is excluded.
//
// Returns: { success, razorpayOrderId, amount (paise), key, codAdvance,
//            foodOrderValue, roomDeliveryCharge, remainingToCollect }
// ============================================================================
app.post('/api/orders/foods-cod-initiate', orderLimiter, authenticateToken, async (req, res) => {
  try {
    const {
      customerId,
      cartItems,
      couponCode,
      deliverySlot,
      deliveryDate,
      deliveryMode,
      deliveryType,
      hostelType,
      hostelName,
      roomNumber,
      deliveryBlock,      // Block Delivery: selected block name (server re-validates)
      vendorId: bodyVendorId,
      collegeId: bodyCollegeId,   // customer's selected college (validated vs allocation)
    } = req.body;

    // -- Basic validation ----------------------------------------------------
    if (!customerId) {
      return res.status(400).json({ success: false, message: 'Customer ID is required.' });
    }
    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return res.status(400).json({ success: false, message: 'Cart is empty.' });
    }

    const vendorId = bodyVendorId || vendorCatalog.DEFAULT_VENDOR_ID;
    const isRestaurantUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(vendorId);

    // -- Restaurant availability check ---------------------------------------
    if (isRestaurantUUID) {
      const { data: restaurantRow } = await supabase
        .from('restaurants')
        .select('id, name, is_active, restaurant_available')
        .eq('id', vendorId)
        .maybeSingle();

      if (!restaurantRow || !restaurantRow.is_active) {
        return res.status(400).json({
          success: false,
          message: 'This restaurant is not available right now.',
          error_code: 'VENDOR_UNAVAILABLE',
        });
      }
      if (restaurantRow.restaurant_available === false) {
        return res.status(400).json({
          success: false,
          message: 'This restaurant is currently closed.',
          error_code: 'VENDOR_CLOSED',
        });
      }
    }

    // -- Delivery slot validation ---------------------------------------------
    const slotValidation = validateDeliverySlot(
      deliverySlot, cartItems, deliveryDate,
      req.body.orderMode || req.body.order_mode,
      req.body.slotInstanceId || req.body.slot_instance_id
    );
    if (!slotValidation.valid) {
      return res.status(400).json({
        success: false,
        message: slotValidation.message,
        error_code: 'SLOT_EXPIRED',
      });
    }
    const dateValidation = validateDeliveryDate(deliveryDate);
    if (!dateValidation.valid) {
      return res.status(400).json({ success: false, message: dateValidation.message });
    }

    // -- Room delivery: server-authoritative charge + partner eligibility -----
    const VALID_HOSTEL_TYPES = ['girls', 'boys'];
    let serverRoomDeliveryCharge = 0;

    if (deliveryType === 'room') {
      if (!hostelType || !VALID_HOSTEL_TYPES.includes(hostelType)) {
        return res.status(400).json({ success: false, message: 'Invalid hostel type for room delivery.' });
      }
      if (!hostelName || !hostelName.trim()) {
        return res.status(400).json({ success: false, message: 'Hostel name is required for room delivery.' });
      }
      // Room delivery charge will be computed after item verification
      // (quantity-based: ≤4 items → ₹19, >4 items → ₹29).

      const requiredPartnerGender = hostelType === 'girls' ? 'female' : 'male';
      const { data: eligiblePartners } = await supabase
        .from('partners')
        .select('id')
        .eq('active', true)
        .eq('is_online', true)
        .eq('gender', requiredPartnerGender)
        .limit(1);

      if (!eligiblePartners || eligiblePartners.length === 0) {
        const genderLabel = hostelType === 'girls' ? 'girl' : 'boy';
        return res.status(503).json({
          success: false,
          message: `No ${genderLabel} delivery partners available at this moment. Try Normal Delivery.`,
          error_code: 'NO_ROOM_DELIVERY_PARTNER',
          hostelType,
        });
      }
    }

    // -- Block Delivery validation (NEW) + load DB-driven charge config -------
    // Same server-authoritative rules as the prepaid flow: block + fee come
    // from delivery_blocks, any active+online partner can fulfil a block order.
    // The order's college is resolved + validated against the restaurant's
    // allocation here (see resolveOrderCollegeId); the charge config is loaded
    // for that specific college.
    const collegeResolution = await resolveOrderCollegeId({
      isRestaurantUUID,
      vendorId,
      requestedCollegeId: bodyCollegeId,
    });
    if (!collegeResolution.ok) {
      return res.status(400).json({ success: false, message: collegeResolution.error, error_code: collegeResolution.code });
    }
    const orderCollegeId = collegeResolution.collegeId;
    // Enforce the restaurant's per-college Open/Closed status (owner toggle).
    // Gates NEW orders only — already-confirmed orders are never affected.
    if (isRestaurantUUID) {
      const openForCollege = await collegeAllocation.isRestaurantOpenForCollege(supabase, vendorId, orderCollegeId);
      if (!openForCollege) {
        return res.status(409).json({
          success: false, error: 'Conflict', error_code: 'RESTAURANT_CLOSED_FOR_COLLEGE',
          message: 'This restaurant is currently closed for the selected college. Please try again later.',
        });
      }
    }
    const chargeConfig = await pricingConfig.loadChargeConfig(orderCollegeId);
    let selectedBlock = null;

    if (deliveryType === 'block') {
      if (!deliveryBlock || !String(deliveryBlock).trim()) {
        return res.status(400).json({ success: false, message: 'Please select a delivery block.' });
      }
      selectedBlock = await pricingConfig.loadBlockByName(orderCollegeId, deliveryBlock);
      if (!selectedBlock) {
        return res.status(400).json({
          success: false,
          message: 'The selected block is not available. Please choose another.',
          error_code: 'BLOCK_UNAVAILABLE',
        });
      }
      const { data: blockPartners } = await supabase
        .from('partners')
        .select('id')
        .eq('active', true)
        .eq('is_online', true)
        .limit(1);
      if (!blockPartners || blockPartners.length === 0) {
        return res.status(503).json({
          success: false,
          message: 'No delivery partners are available at this moment. Please try Normal Delivery.',
          error_code: 'NO_BLOCK_DELIVERY_PARTNER',
        });
      }
    }

    // -- Fetch customer -------------------------------------------------------
    const { data: customer, error: custError } = await supabase
      .from('customers')
      .select('*')
      .eq('id', customerId)
      .single();

    if (custError || !customer) {
      return res.status(404).json({ success: false, message: 'Customer not found. Please log in again.' });
    }

    // -- Validate cart items and resolve server prices ------------------------
    let serverCalculatedTotal = 0;
    const verifiedItems = [];

    for (const cartItem of cartItems) {
      if (!cartItem.id || !cartItem.quantity || cartItem.quantity < 1) {
        return res.status(400).json({ success: false, message: 'Invalid cart item. Please refresh your cart.' });
      }
      let productData = await getProductFromCatalog(
        cartItem.id, cartItem.productType || cartItem.type, vendorId
      );
      if (!productData && cartItem.name) {
        productData = await getProductByName(cartItem.name, vendorId);
      }
      if (!productData) {
        return res.status(400).json({
          success: false,
          message: `Product "${cartItem.name || cartItem.id}" not found. Please refresh your cart.`,
        });
      }
      const serverPrice = parseFloat(productData.price);
      const quantity = parseInt(cartItem.quantity);
      serverCalculatedTotal += serverPrice * quantity;
      verifiedItems.push({
        id: productData.id,
        name: productData.name,
        price: serverPrice,
        quantity,
        total: serverPrice * quantity,
        productType: cartItem.productType || productData.type || 'fastfood',
        type: cartItem.type || productData.type,
        vendorId,
      });
    }

    // -- College-specific pricing + availability ------------------------------
    // Replace base prices with the SELECTED COLLEGE's effective prices and
    // reject items unavailable in that college (override.is_available, else
    // base in_stock). ONE shared menu; overrides in menu_item_college_overrides.
    {
      const college = await collegeMenu.applyCollegePricing(supabase, verifiedItems, orderCollegeId);
      verifiedItems.length = 0;
      verifiedItems.push(...college.items);
      serverCalculatedTotal = college.total;
      if (college.unavailable.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Items unavailable: ${college.unavailable.join(', ')}`,
        });
      }
    }

    // -- Room delivery charge: quantity-based (server-authoritative) ----------
    if (deliveryType === 'room') {
      const totalItems = pricing.calculatePacketCount(verifiedItems);
      // Use DB-configured fees (migration 035) when present; fall back to hardcoded constants.
      const roomStd = Number(chargeConfig.room_delivery_fee_standard);
      const roomPrm = Number(chargeConfig.room_delivery_fee_premium);
      serverRoomDeliveryCharge = totalItems <= pricing.NIVA_FOODS_QUANTITY_THRESHOLD
        ? (Number.isFinite(roomStd) ? roomStd : pricing.getNivaFoodsRoomDeliveryCharge(totalItems))
        : (Number.isFinite(roomPrm) ? roomPrm : pricing.getNivaFoodsRoomDeliveryCharge(totalItems));
      console.log(`[FOODS-COD-INITIATE] Room delivery: ${totalItems} item(s) -> Rs.${serverRoomDeliveryCharge}`);
    }

    // -- Coupon validation (server-side, shared couponEngine) ----------------
    // Supports food discounts AND the new Free Room Delivery benefit, with
    // restaurant/cuisine/min-order/usage-limit eligibility. The backend is the
    // sole authority � client-supplied totals are never trusted.
    let discountAmount = 0;
    let appliedCoupon = null;
    const originalRoomDeliveryCharge = serverRoomDeliveryCharge;
    let couponFreeRoomDelivery = false;
    let couponRoomDiscount = 0;
    let couponWaiveGst = false;

    const couponResult = await applyCouponServerSide(supabase, {
      couponCode,
      verifiedItems,
      serverCalculatedTotal,
      deliveryType,
      roomDeliveryCharge: serverRoomDeliveryCharge,
      customerId,
      collegeId: orderCollegeId,
    });

    if (couponResult.error) {
      // Coupon was supplied but is invalid � reject rather than silently charging
      // the normal fee (Requirement: reject if invalid before order creation).
      return res.status(400).json({
        success: false,
        message: couponResult.error.message,
        error_code: 'COUPON_INVALID',
      });
    }

    if (couponResult.applied) {
      discountAmount = couponResult.discountAmount || 0;
      appliedCoupon = couponResult.appliedCoupon;
      couponWaiveGst = couponResult.waiveGst === true;
      if (couponResult.freeRoomDelivery) {
        couponFreeRoomDelivery = true;
        couponRoomDiscount = couponResult.roomDeliveryDiscount || 0;
        serverRoomDeliveryCharge = couponResult.finalRoomDeliveryCharge; // zeroed room fee
      }
    }

    // -- COD ADVANCE CALCULATION (server-authoritative) -----------------------
    // Based on FOOD ORDER VALUE ONLY � delivery fee is excluded.
    //
    //   food_order_value <= Rs.500  ->  cod_advance = Rs.9 (flat)
    //   food_order_value >  Rs.500  ->  cod_advance = 3% of food_order_value
    //
    // Integer-paise arithmetic to avoid floating-point errors.
    // Example: Rs.501 * 3% = 50100 * 0.03 = 1503 paise = Rs.15.03 (exact).
    const foodOrderValue = Math.max(serverCalculatedTotal - discountAmount, 0);

    if (foodOrderValue <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid order amount.' });
    }

    // COD advance = NIVA Foods specific rule, now via centralized pricing module:
    //   food_order_value <= Rs.500 -> flat Rs.9 (unchanged tier)
    //   food_order_value >  Rs.500 -> 4% of food_order_value (was 3%)
    // If cod_advance_enabled = false for this college, the advance is forced to 0.
    const codAdvanceAllowed = chargeConfig.cod_advance_enabled !== false;
    // ── Diagnostic: log chargeConfig so you can see exactly what was loaded ──
    console.log(`[FOODS-COD-INITIATE] chargeConfig for college ${orderCollegeId}: cod_advance_enabled=${chargeConfig.cod_advance_enabled} cod_flat_amount=${chargeConfig.cod_flat_amount} (codAdvanceAllowed=${codAdvanceAllowed}) version=${chargeConfig.version}`);
    const codAdvance = codAdvanceAllowed
      ? pricing.calculateFoodsCodAdvance(
          foodOrderValue,
          pricingConfig.toCodOpts(chargeConfig, { waiveGst: couponWaiveGst }),
        )
      : 0;
    // Informational breakdown field: the percent-tier portion only (0 at/below the Rs.500 flat tier)
    const foodOrderValuePaiseForBreakdown = Math.round(foodOrderValue * 100);
    const codPercentCharge = (!couponWaiveGst && codAdvanceAllowed && foodOrderValuePaiseForBreakdown > pricing.COD_FLAT_THRESHOLD_PAISE)
      ? codAdvance
      : 0;

    // -- Block Delivery charge + GST + handling (server-authoritative) --------
    // Block fee is computed from the packet count (sum of cart quantities) and
    // the DB block row. GST + handling come from charge_config (default OFF).
    const packetCount = pricing.calculatePacketCount(verifiedItems);
    const blockDeliveryCharge = deliveryType === 'block'
      ? pricing.calculateBlockDeliveryCharge(selectedBlock, packetCount)
      : 0;
    // PROMOTIONAL WAIVER (fixed, every order): GST is ALWAYS ₹0 ("GST FREE"),
    // regardless of charge_config, so it is never added to the COD advance /
    // Razorpay amount. Delivery (room/block), handling and the COD advance are
    // preserved below.
    const gstAmount = 0;
    const handlingCharge = pricing.calculateHandlingCharge({
      enabled: chargeConfig.handling_enabled,
      amount: chargeConfig.handling_amount,
    });

    // Total Razorpay charge (COD) = COD advance + delivery fee (room OR block)
    // + GST + handling. The partner still collects the full food value at the
    // door; the advance is NIVA's fee, separate from the food payment.
    const totalRazorpayAmountRupees = codAdvance + serverRoomDeliveryCharge
      + blockDeliveryCharge + gstAmount + handlingCharge;
    const totalRazorpayPaise = Math.round(totalRazorpayAmountRupees * 100);

    // The Razorpay advance is ALWAYS the admin-configured amount — never a
    // hardcoded fallback. If the Price Controller sets the COD flat advance to
    // ₹0 (and there are no other online-collected fees), the online charge is
    // genuinely ₹0: we must NOT silently substitute the legacy ₹9. A ₹0 total
    // is handled below by creating the COD order directly (no Razorpay), which
    // also respects Razorpay's ₹1 minimum. The admin's configured value is the
    // single source of truth for the advance.
    const razorpayPaise = totalRazorpayPaise;
    const razorpayRupees = razorpayPaise / 100;

    // The partner collects the FULL food order value at the door.
    // The COD advance is NIVA's platform fee � it is separate from the food payment.
    // Do NOT deduct the advance from what the partner collects.
    const remainingToCollect = foodOrderValue;

    console.log(`[FOODS-COD-INITIATE] food=Rs.${foodOrderValue} advance=Rs.${codAdvance} roomFee=Rs.${serverRoomDeliveryCharge} razorpayTotal=Rs.${totalRazorpayAmountRupees} partnerCollects=Rs.${remainingToCollect}`);

    // -- Resolve restaurant ---------------------------------------------------
    const { restaurantId: resolvedRestaurantId, error: restaurantError } =
      await resolveRestaurantFromItems(verifiedItems);
    if (restaurantError) {
      return res.status(400).json({ success: false, message: restaurantError });
    }

    // -- Per-restaurant slot availability (restaurant-disabled slot) ----------
    // Independently re-check, immediately before creating the order, that this
    // restaurant still has the selected scheduled slot enabled. Never trusts
    // client-sent availability. The DB trigger trg_orders_slot_guard is the
    // race-safe backstop; this surfaces a clean 409 early. (bug fix: 042)
    {
      const slotCheck = await slotService.assertRestaurantSlotAvailable({
        supabase,
        restaurantId: resolvedRestaurantId,
        slotInstanceId: req.body.slot_instance_id || req.body.slotInstanceId,
        orderMode: req.body.order_mode || req.body.orderMode,
      });
      if (!slotCheck.ok) {
        return res.status(slotCheck.status).json({
          success: false,
          error_code: slotCheck.error_code,
          message: slotCheck.message,
        });
      }
    }

    let resolvedVendorName = null;
    if (resolvedRestaurantId) {
      const { data: restRow } = await supabase
        .from('restaurants')
        .select('name')
        .eq('id', resolvedRestaurantId)
        .maybeSingle();
      resolvedVendorName = restRow?.name || null;
    }

    // -- Create Razorpay order for advance amount only ------------------------
    // Guard: skip Razorpay entirely in TWO cases:
    //   1. Admin has disabled COD advance for this college (cod_advance_enabled = false).
    //      This is the authoritative backend check — the frontend toggle is display-only.
    //      Even if room/block delivery fees are non-zero, we do NOT open Razorpay: the
    //      admin's intent is "no upfront payment whatsoever" for this campus.
    //   2. The calculated total Razorpay charge happens to be ₹0 (e.g. all fees are 0).
    //      Razorpay rejects orders with amount = 0 (min ₹1), so bypass regardless.
    //
    // In both cases we create the COD order directly in the orders table, skip
    // pending_orders entirely, and return { success: true, freeAdvance: true, orderId }.
    if (!codAdvanceAllowed || razorpayPaise === 0) {
      console.log(`[FOODS-COD-INITIATE] Direct COD order -> codAdvanceEnabled=${codAdvanceAllowed} razorpayPaise=${razorpayPaise}`);

      const { status: resolvedStatus, deliveryType: finalDeliveryType } =
        resolveOrderStatusAndDeliveryType(deliveryType);

      const orderItems = verifiedItems.map((item) => ({
        id: item.id, name: item.name, price: item.price, quantity: item.quantity,
        total: item.price * item.quantity, type: item.type || item.productType || 'fastfood',
      }));

      // Best-effort order number
      let orderNumber = null;
      if (resolvedRestaurantId) {
        try {
          const { data: r } = await supabase.from('restaurants')
            .select('id, name, restaurant_code').eq('id', resolvedRestaurantId).maybeSingle();
          if (r) {
            const { generateOrderNumber } = require('./lib/orderNumberService');
            orderNumber = await generateOrderNumber(supabase, { restaurant: r, deliveryType: finalDeliveryType });
          }
        } catch {}
      }

      const freeOrderRecord = {
        vendor_id: vendorId,
        vendor_name: resolvedVendorName || null,
        customer_id: customerId || null,
        customer_name: customer?.name || 'Customer',
        customer_email: customer?.email || '',
        customer_phone: customer?.phone || '',
        customer_college: customer?.college || '',
        items: JSON.stringify(orderItems),
        total_amount: 0,
        status: resolvedStatus || 'placed',
        order_date: new Date().toISOString(),
        placed_at: new Date().toISOString(),
        payment_method: 'cod',
        payment_id: null,
        razorpay_order_id: null,
        webhook_verified: false,
        delivery_slot: deliveryMode === 'instant' ? 'Instant Delivery' : (deliverySlot || 'Instant Delivery'),
        delivery_date: deliveryDate || new Date().toISOString().split('T')[0],
        delivery_mode: deliveryMode || 'instant',
        order_mode: req.body.orderMode || req.body.order_mode || null,
        slot_instance_id: req.body.slotInstanceId || req.body.slot_instance_id || null,
        delivery_type: finalDeliveryType || deliveryType,
        hostel_type: deliveryType === 'room' ? hostelType : null,
        hostel_name: deliveryType === 'room' ? (hostelName || null) : null,
        room_number: deliveryType === 'room' ? (roomNumber || null) : null,
        room_delivery_charge: serverRoomDeliveryCharge,
        delivery_block: deliveryType === 'block' ? (selectedBlock?.name || deliveryBlock) : null,
        block_delivery_charge: blockDeliveryCharge,
        number_of_packets: deliveryType === 'block' ? packetCount : null,
        gst_amount: gstAmount,
        gst_percent: chargeConfig.gst_enabled ? chargeConfig.gst_percent : 0,
        handling_charge: handlingCharge,
        college_id: orderCollegeId,
        charge_config_version: chargeConfig.version || null,
        restaurant_id: resolvedRestaurantId || null,
        order_number: orderNumber,
        food_amount: foodOrderValue,
        cod_advance: 0,
        cod_tax: 0,
        // When COD advance is disabled the partner collects the full order value
        // (food + any delivery fees) in cash at the door — nothing was charged
        // online. When advance was simply ₹0 (normal delivery, no fees), it's
        // just the food amount.
        remaining_to_collect: codAdvanceAllowed
          ? foodOrderValue
          : Math.round((foodOrderValue + serverRoomDeliveryCharge + blockDeliveryCharge + gstAmount + handlingCharge) * 100) / 100,
        coupon_code: appliedCoupon?.code || null,
        coupon_discount: discountAmount,
        coupon_free_room_delivery: couponFreeRoomDelivery,
        coupon_room_discount: couponRoomDiscount,
        original_room_delivery_charge: originalRoomDeliveryCharge,
        coupon_waive_gst: couponWaiveGst,
        penalty_fee: 0, partner_amount: 0, vendor_amount: 0, maintenance_amount: 0,
        gate_confirmation: false, is_subscription: false, delivery_dates: '[]',
      };

      const { data: freeOrder, error: freeOrderErr } = await supabase
        .from('orders').insert([freeOrderRecord]).select().single();

      if (freeOrderErr) {
        console.error('[FOODS-COD-INITIATE] Free-advance order creation failed:', freeOrderErr.message);
        return res.status(500).json({ success: false, message: 'Failed to create order. Please try again.' });
      }

      await notifyNivaFoodsOrderPlaced(freeOrder).catch((err) =>
        console.error('[FOODS-COD-INITIATE] notify failed (non-fatal):', err.message)
      );

      return res.json({
        success: true,
        freeAdvance: true,
        orderId: freeOrder.id,
        codAdvance: 0,
        remainingToCollect: freeOrderRecord.remaining_to_collect,
        message: 'Order placed. No advance required.',
      });
    }

    const razorpayOrder = await razorpay.orders.create({
      amount: razorpayPaise,
      currency: 'INR',
      receipt: `cod_adv_${Date.now()}`,
      notes: {
        order_type: 'cod_advance',
        customer_id: customerId,
        food_order_value: String(foodOrderValue),
        cod_advance: String(codAdvance),
        delivery_type: deliveryType || 'normal',
      },
    });

    if (!razorpayOrder || !razorpayOrder.id) {
      return res.status(500).json({
        success: false,
        message: 'Failed to create payment order. Please try again.',
      });
    }

    // -- Store in pending_orders for verification -----------------------------
    // payment_type = 'cod_advance' tells verify-foods-cod-advance to build a COD
    // order (not prepaid). All order data is preserved here until payment succeeds.
    const { error: pendingError } = await supabase
      .from('pending_orders')
      .upsert({
        razorpay_order_id: razorpayOrder.id,
        vendor_id: vendorId,
        customer_id: customerId || null,
        items: JSON.stringify(verifiedItems),
        original_amount: serverCalculatedTotal,
        discount_amount: discountAmount,
        // final_amount = what Razorpay actually collects (advance + optional fees)
        final_amount: razorpayRupees,
        // food_amount = actual food order value (stored for retrieval in verify step)
        food_amount: foodOrderValue,
        // cod_tax = cod advance amount (reuses existing column; semantics preserved)
        cod_tax: codAdvance,
        coupon_code: appliedCoupon?.code || null,
        delivery_slot: deliverySlot,
        delivery_date: deliveryDate,
        delivery_mode: deliveryMode || null,
        // Slot delivery (additive; null for Available-Now/legacy)
        order_mode: req.body.orderMode || req.body.order_mode || null,
        slot_instance_id: req.body.slotInstanceId || req.body.slot_instance_id || null,
        delivery_type: deliveryType || 'normal',
        hostel_type: deliveryType === 'room' ? hostelType : null,
        hostel_name: deliveryType === 'room' ? hostelName : null,
        room_number: deliveryType === 'room' ? (roomNumber || null) : null,
        room_delivery_charge: serverRoomDeliveryCharge,
        // Block Delivery snapshot (migration 023)
        delivery_block: deliveryType === 'block' ? selectedBlock.name : null,
        block_delivery_charge: blockDeliveryCharge,
        number_of_packets: deliveryType === 'block' ? packetCount : null,
        // GST + handling snapshot (config-driven)
        gst_amount: gstAmount,
        gst_percent: chargeConfig.gst_enabled ? chargeConfig.gst_percent : 0,
        handling_charge: handlingCharge,
        college_id: orderCollegeId,
        charge_config_version: chargeConfig.version,
        coupon_free_room_delivery: couponFreeRoomDelivery,
        coupon_room_discount: couponRoomDiscount,
        original_room_delivery_charge: originalRoomDeliveryCharge,
        coupon_waive_gst: couponWaiveGst,
        cod_percent_charge: codPercentCharge,
        pricing_version: pricing.PRICING_VERSION,
        restaurant_id: resolvedRestaurantId || null,
        vendor_name: resolvedVendorName,
        payment_type: 'cod_advance',
        status: 'pending',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      }, { onConflict: 'razorpay_order_id' })
      .select()
      .single();

    if (pendingError) {
      console.error('[FOODS-COD-INITIATE] pending_orders upsert failed:', pendingError.message);
      return res.status(500).json({
        success: false,
        message: 'Could not prepare your order for payment. Please try again.',
        error_code: 'PENDING_ORDER_FAILED',
      });
    }

    return res.json({
      success: true,
      key: razorpayKeyId,
      razorpayOrderId: razorpayOrder.id,
      amount: razorpayOrder.amount,              // paise � Razorpay uses this
      amountInRupees: razorpayRupees,       // for display
      codAdvance,                                // advance only (Rs.9 flat or 4%)
      codPercentCharge,
      foodOrderValue,
      roomDeliveryCharge: serverRoomDeliveryCharge,
      blockDeliveryCharge,                       // 0 unless Block Delivery
      deliveryBlock: deliveryType === 'block' ? selectedBlock.name : null,
      packetCount: deliveryType === 'block' ? packetCount : undefined,
      gstAmount,                                 // 0 unless GST enabled
      handlingCharge,                            // 0 unless handling enabled
      remainingToCollect,
    });

  } catch (error) {
    console.error('[FOODS-COD-INITIATE] Unexpected error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to initiate COD order. Please try again.' });
  }
});

// ============================================================================
// NIVA FOODS � COD ADVANCE: VERIFY PAYMENT & CREATE ORDER (Step 2 of 2)
// ============================================================================
// Called after the customer successfully pays the COD advance via Razorpay.
// Verifies the HMAC signature and confirms capture with Razorpay, then creates
// the actual COD order in the orders table.
//
// After this call:
//   orders.payment_method        = 'cod'   (still a COD order)
//   orders.payment_id            = razorpay_payment_id  (advance proof)
//   orders.cod_advance           = amount paid online (Rs.9 or 3%)
//   orders.cod_tax               = same as cod_advance (analytics field)
//   orders.food_amount           = full food order value
//   orders.remaining_to_collect  = food_amount (partner collects FULL food value; advance is NIVA's fee)
//   orders.total_amount          = cod_advance + room_delivery_charge (NIVA received)
//
// Restaurant/Partner receive the COD order via the existing notifyNivaFoodsOrderPlaced.
// Neither the Restaurant app nor the Partner app is modified.
// ============================================================================
app.post('/api/payment/verify-foods-cod-advance', paymentLimiter, async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      customer_id,
      customer_name,
      customer_email,
      customer_phone,
      customer_college,
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment details.' });
    }
    if (!razorpayKeySecret) {
      return res.status(500).json({ success: false, message: 'Payment verification not configured.' });
    }

    // -- Step 1: Verify Razorpay HMAC signature -------------------------------
    const sigBody = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSig = crypto
      .createHmac('sha256', razorpayKeySecret)
      .update(sigBody)
      .digest('hex');

    if (!safeCompareHex(expectedSig, razorpay_signature)) {
      console.error('[VERIFY-COD-ADVANCE] Invalid signature for', razorpay_payment_id);
      return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
    }

    // -- Step 2: Idempotency � return existing order if already created -------
    const { data: existingOrder } = await supabase
      .from('orders')
      .select('*')
      .eq('payment_id', razorpay_payment_id)
      .maybeSingle();

    if (existingOrder) {
      console.log('[VERIFY-COD-ADVANCE] Duplicate callback � order already exists:', existingOrder.id);
      // The Razorpay webhook (source of truth) most likely created this order
      // already. On serverless (Vercel) the webhook's own FCM push is unreliable
      // because the instance freezes right after responding. This verify call is
      // the reliable, client-driven path, so re-fire the new-order push here �
      // exactly like the prepaid /api/payment/verify "order already exists" branch.
      // Client-side alerting is idempotent per orderId, so a duplicate push
      // never causes a double siren.
      await notifyNivaFoodsOrderPlaced(existingOrder).catch(err =>
        console.error('[VERIFY-COD-ADVANCE] duplicate-path re-push failed (non-fatal):', err.message)
      );
      return res.json({
        success: true,
        message: 'Payment already verified',
        duplicate: true,
        orderId: existingOrder.id,
        order: existingOrder,
      });
    }

    // -- Step 3: Confirm payment captured with Razorpay -----------------------
    let payment;
    try {
      payment = await razorpay.payments.fetch(razorpay_payment_id);
    } catch (e) {
      console.error('[VERIFY-COD-ADVANCE] Razorpay fetch failed:', e.message);
      return res.status(500).json({
        success: false,
        message: 'Could not verify payment with Razorpay.',
      });
    }

    if (payment.status !== 'captured' && payment.status !== 'authorized') {
      return res.status(400).json({
        success: false,
        message: `Payment status: ${payment.status}. Please try again.`,
        status: payment.status,
      });
    }

    // -- Step 4: Load pending_order (holds all COD order data) ----------------
    const { data: pending, error: pendingErr } = await supabase
      .from('pending_orders')
      .select('*')
      .eq('razorpay_order_id', razorpay_order_id)
      .maybeSingle();

    if (pendingErr || !pending) {
      console.error('[VERIFY-COD-ADVANCE] No pending_order for', razorpay_order_id);
      return res.status(404).json({
        success: false,
        message: 'Order data not found. If money was deducted, please contact support.',
        payment_id: razorpay_payment_id,
      });
    }

    // Safety: only accept cod_advance payments at this endpoint
    if (pending.payment_type !== 'cod_advance') {
      console.error('[VERIFY-COD-ADVANCE] Wrong payment_type:', pending.payment_type);
      return res.status(400).json({
        success: false,
        message: 'This endpoint only handles COD advance payments.',
      });
    }

    // -- Step 5: Amount integrity check ---------------------------------------
    const expectedPaise = Math.round(Number(pending.final_amount) * 100);
    if (payment.amount !== expectedPaise) {
      console.error(`[VERIFY-COD-ADVANCE] Amount mismatch: expected ${expectedPaise} got ${payment.amount}`);
      await supabase
        .from('pending_orders')
        .update({ status: 'amount_mismatch', updated_at: new Date().toISOString() })
        .eq('razorpay_order_id', razorpay_order_id);
      return res.status(400).json({
        success: false,
        message: 'Payment amount mismatch.',
        error_code: 'AMOUNT_MISMATCH',
      });
    }

    // -- Step 6: Race-condition idempotency re-check ---------------------------
    const { data: raceCheck } = await supabase
      .from('orders')
      .select('id')
      .eq('payment_id', razorpay_payment_id)
      .maybeSingle();
    if (raceCheck) {
      const { data: full } = await supabase
        .from('orders')
        .select('*')
        .eq('payment_id', razorpay_payment_id)
        .maybeSingle();
      // Same reliability guarantee as the Step 2 duplicate branch: re-fire the
      // client-driven new-order push so the Restaurant/Partner siren rings in the
      // background even if the webhook created this order. Idempotent per orderId.
      if (full) {
        await notifyNivaFoodsOrderPlaced(full).catch(err =>
          console.error('[VERIFY-COD-ADVANCE] race-path re-push failed (non-fatal):', err.message)
        );
      }
      return res.json({
        success: true,
        message: 'Payment already verified',
        duplicate: true,
        orderId: full?.id,
        order: full,
      });
    }

    // -- Step 7: Resolve customer details ------------------------------------
    let cust = {
      customer_name: customer_name || 'Customer',
      customer_email: customer_email || '',
      customer_phone: customer_phone || '',
      customer_college: customer_college || '',
    };
    if (pending.customer_id) {
      const { data: c } = await supabase
        .from('customers')
        .select('name, email, phone, college')
        .eq('id', pending.customer_id)
        .maybeSingle();
      if (c) {
        cust = {
          customer_name: c.name || customer_name || 'Customer',
          customer_email: c.email || customer_email || '',
          customer_phone: c.phone || customer_phone || '',
          customer_college: c.college || customer_college || '',
        };
      }
    }

    // For room deliveries, use recipient details from settlement_breakdown if present
    if (pending.delivery_type === 'room' && pending.settlement_breakdown) {
      try {
        const breakdown = typeof pending.settlement_breakdown === 'string'
          ? JSON.parse(pending.settlement_breakdown)
          : pending.settlement_breakdown;
        if (breakdown.recipient_name) cust.customer_name = breakdown.recipient_name;
        if (breakdown.recipient_phone) cust.customer_phone = breakdown.recipient_phone;
        if (breakdown.recipient_college) cust.customer_college = breakdown.recipient_college;
      } catch { /* ignore parse errors */ }
    }

    // -- Step 8: Reconstruct COD amounts from pending_order -------------------
    // food_amount = full food order value   (stored in pending_orders.food_amount)
    // cod_tax     = cod advance amount      (stored in pending_orders.cod_tax)
    // final_amount= advance + room fee      (what Razorpay actually collected)
    const foodOrderValue = parseFloat(pending.food_amount) || 0;
    const codAdvance = parseFloat(pending.cod_tax) || 0;
    const serverRoomDeliveryCharge = parseFloat(pending.room_delivery_charge) || 0;
    // Partner collects the FULL food order value � the advance is NIVA's fee, not a deduction.
    const remainingToCollect = foodOrderValue;
    const resolvedDeliveryType = pending.delivery_type || 'normal';

    console.log(`[VERIFY-COD-ADVANCE] food=Rs.${foodOrderValue} advance=Rs.${codAdvance} roomFee=Rs.${serverRoomDeliveryCharge} remaining=Rs.${remainingToCollect}`);

    // -- Step 9: Resolve status and delivery type ----------------------------
    const { status: resolvedStatus, deliveryType: finalDeliveryType } =
      resolveOrderStatusAndDeliveryType(resolvedDeliveryType);

    // -- Step 10: Build order items array -------------------------------------
    const parsedItems = typeof pending.items === 'string'
      ? JSON.parse(pending.items)
      : pending.items;
    const orderItems = (parsedItems || []).map(item => ({
      id: item.id,
      name: item.name,
      price: item.price,
      quantity: item.quantity,
      total: item.total,
      type: item.type || item.productType || 'fastfood',
    }));

    // -- Step 11: Generate order number (best-effort) --------------------------
    let orderNumber = null;
    if (pending.restaurant_id) {
      try {
        const { data: r } = await supabase
          .from('restaurants')
          .select('id, name, restaurant_code')
          .eq('id', pending.restaurant_id)
          .maybeSingle();
        if (r) {
          const { generateOrderNumber } = require('./lib/orderNumberService');
          orderNumber = await generateOrderNumber(supabase, {
            restaurant: r,
            deliveryType: finalDeliveryType,
          });
          if (orderNumber) {
            console.log('[VERIFY-COD-ADVANCE] Generated order_number:', orderNumber);
          }
        }
      } catch (numErr) {
        console.error('[VERIFY-COD-ADVANCE] order_number generation failed:', numErr.message);
      }
    }

    // -- Step 12: Insert COD order into orders table ---------------------------
    //
    // Field semantics:
    //   payment_method     = 'cod'                � this is still a COD order
    //   payment_id         = razorpay_payment_id  � proof of advance payment
    //   razorpay_order_id  = Razorpay order for advance
    //   total_amount       = cod_advance + room_delivery_charge (NIVA received online)
    //   food_amount        = full food order value (partner responsibility)
    //   cod_advance        = amount already paid online � DO NOT collect again
    //   cod_tax            = cod_advance (reuses existing analytics column)
    //   remaining_to_collect = food_amount  (partner collects FULL food value at door;
    //                           the advance is NIVA's fee, not a deduction)
    const orderRecord = {
      vendor_id: pending.vendor_id || 'niva-fastfoods',
      vendor_name: pending.vendor_name || null,
      customer_id: pending.customer_id || null,
      ...cust,
      items: JSON.stringify(orderItems),
      total_amount: codAdvance + serverRoomDeliveryCharge,
      status: resolvedStatus || 'placed',
      order_date: new Date().toISOString(),
      placed_at: new Date().toISOString(),
      payment_method: 'cod',
      payment_id: razorpay_payment_id,
      razorpay_order_id: razorpay_order_id,
      webhook_verified: false,
      delivery_slot: pending.delivery_mode === 'instant'
        ? 'Instant Delivery'
        : (pending.delivery_slot || 'Instant Delivery'),
      delivery_date: pending.delivery_date || new Date().toISOString().split('T')[0],
      delivery_mode: pending.delivery_mode || 'instant',
      // Slot delivery (additive; DB trigger reserves capacity + fills snapshot)
      order_mode: pending.order_mode || null,
      slot_instance_id: pending.slot_instance_id || null,
      delivery_type: finalDeliveryType || resolvedDeliveryType,
      hostel_type: resolvedDeliveryType === 'room' ? pending.hostel_type : null,
      hostel_name: resolvedDeliveryType === 'room' ? (pending.hostel_name || null) : null,
      room_number: resolvedDeliveryType === 'room' ? (pending.room_number || null) : null,
      room_delivery_charge: serverRoomDeliveryCharge,
      // Block Delivery + charge snapshot (migration 023) — carried from pending.
      delivery_block: resolvedDeliveryType === 'block' ? (pending.delivery_block || null) : null,
      block_delivery_charge: parseFloat(pending.block_delivery_charge) || 0,
      number_of_packets: pending.number_of_packets || null,
      gst_amount: parseFloat(pending.gst_amount) || 0,
      gst_percent: parseFloat(pending.gst_percent) || 0,
      handling_charge: parseFloat(pending.handling_charge) || 0,
      college_id: pending.college_id || null,
      charge_config_version: pending.charge_config_version != null ? parseInt(pending.charge_config_version, 10) : null,
      restaurant_id: pending.restaurant_id || null,
      order_number: orderNumber,
      food_amount: foodOrderValue,
      cod_advance: codAdvance,
      cod_tax: codAdvance,
      remaining_to_collect: remainingToCollect,
      coupon_code: pending.coupon_code || null,
      coupon_discount: parseFloat(pending.discount_amount) || 0,
      coupon_free_room_delivery: pending.coupon_free_room_delivery === true,
      coupon_room_discount: parseFloat(pending.coupon_room_discount) || 0,
      original_room_delivery_charge: pending.original_room_delivery_charge != null
        ? parseFloat(pending.original_room_delivery_charge)
        : serverRoomDeliveryCharge,
      coupon_waive_gst: pending.coupon_waive_gst === true,
      penalty_fee: 0,
      partner_amount: 0,
      vendor_amount: 0,
      maintenance_amount: 0,
      gate_confirmation: false,
      is_subscription: false,
      delivery_dates: '[]',
    };

    const { data: savedOrder, error: orderError } = await supabase
      .from('orders')
      .insert([orderRecord])
      .select()
      .single();

    if (orderError) {
      // Handle unique constraint violation (duplicate payment_id)
      if (orderError.code === '23505') {
        const { data: dup } = await supabase
          .from('orders')
          .select('*')
          .eq('payment_id', razorpay_payment_id)
          .maybeSingle();
        if (dup) {
          console.log('[VERIFY-COD-ADVANCE] Duplicate via constraint:', dup.id);
          return res.json({ success: true, message: 'Payment verified', duplicate: true, orderId: dup.id, order: dup });
        }
      }
      console.error('[VERIFY-COD-ADVANCE] Order insert error:', orderError.message, '|', orderError.details);
      return res.status(500).json({
        success: false,
        message: 'Payment captured but order could not be saved. Please contact support.',
        payment_id: razorpay_payment_id,
      });
    }

    console.log(`[VERIFY-COD-ADVANCE] COD order created: ${savedOrder.id} | food=Rs.${foodOrderValue} advance=Rs.${codAdvance} remaining=Rs.${remainingToCollect}`);

    // Generate this order's scratch card so it is available immediately after
    // placement. Credited only on delivery, voided if cancelled — safe for COD.
    try {
      await walletService.generateRewardForOrder(supabase, savedOrder);
    } catch (rwErr) {
      console.warn('[VERIFY-COD-ADVANCE] reward generation failed (non-fatal):', rwErr.message);
    }

    // -- Step 13: Mark pending_order as paid ----------------------------------
    await supabase
      .from('pending_orders')
      .update({
        status: 'paid',
        payment_id: razorpay_payment_id,
        updated_at: new Date().toISOString(),
      })
      .eq('razorpay_order_id', razorpay_order_id);

    // -- Step 14: Record coupon redemption + bump usage (idempotent) ----------
    // recordRedemption writes an immutable coupon_redemptions ledger row and
    // atomically increments coupons.times_used exactly once per order+coupon,
    // so duplicate callbacks / retries can never double-count.
    if (savedOrder.coupon_code) {
      await recordRedemption(supabase, savedOrder)
        .catch(err => console.error('[VERIFY-COD-ADVANCE] recordRedemption failed (non-fatal):', err.message));
    }

    // -- Step 15: Send customer confirmation email (non-blocking) -------------
    // payment_method = 'cod' so the email correctly identifies this as a COD order.
    // The email does NOT say the full amount was prepaid.
    sendEmailsToAll('orderPlaced', {
      orderId: String(savedOrder.id).slice(0, 8).toUpperCase(),
      customer_name: savedOrder.customer_name || 'Customer',
      customer_email: savedOrder.customer_email || '',
      customer_phone: savedOrder.customer_phone || '',
      customer_college: savedOrder.customer_college || '',
      total_amount: foodOrderValue,
      items: orderItems,
      payment_method: 'cod',
    }).catch(err => {
      console.error('[VERIFY-COD-ADVANCE] Customer email failed (non-fatal):', err.message);
    });

    // -- Step 16: Notify restaurant + eligible partners -----------------------
    // Uses the EXACT same notifier as prepaid NIVA Foods orders.
    // Restaurant app receives COD order tag unchanged.
    // Partner app shows food_amount and cod_advance via existing fields.
    // Neither Restaurant app nor Partner app is modified.
    await notifyNivaFoodsOrderPlaced(savedOrder).catch(err => {
      console.error('[VERIFY-COD-ADVANCE] notifyNivaFoodsOrderPlaced failed (non-fatal):', err.message);
    });

    return res.json({
      success: true,
      message: 'COD advance payment verified. Order placed.',
      orderId: savedOrder.id,
      order: savedOrder,
      codAdvance,
      foodOrderValue,
      remainingToCollect,
    });

  } catch (error) {
    console.error('[VERIFY-COD-ADVANCE] Unexpected error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to verify payment. Please contact support.',
      payment_id: req.body?.razorpay_payment_id,
    });
  }
});




// Create Razorpay order - SECURE VERSION
// Frontend must send: { cartItems: [{id, productType, quantity}], couponCode? }
app.post('/api/payment/create-order', paymentLimiter, authenticateToken, async (req, res) => {
  try {
    const {
      cartItems,
      couponCode,
      customerId,
      deliverySlot,
      deliveryDate,
      deliveryMode,
      deliveryType,
      hostelType,
      hostelName,
      roomNumber,
      roomDeliveryCharge,
      deliveryBlock,      // Block Delivery: selected block name (server re-validates)
      vendorId: bodyVendorId,
      vendor_id: bodyVendorIdSnake,
      collegeId: bodyCollegeId,       // customer's selected college (validated vs allocation)
      college_id: bodyCollegeIdSnake, // snake_case alias
      useWallet,          // boolean intent — customer chose to apply wallet
      walletRedeem,       // requested rupees to redeem (server re-validates)
    } = req.body;

    const vendorId = bodyVendorId || bodyVendorIdSnake || vendorCatalog.DEFAULT_VENDOR_ID;

    // If vendorId looks like a UUID (restaurant ID), check the restaurants table directly.
    // Legacy 'niva-fastfoods' style IDs go through the vendors table as before.
    const isRestaurantUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(vendorId);

    if (isRestaurantUUID) {
      // Direct restaurant lookup � check is_active and restaurant_available
      const { data: restaurantRow } = await supabase
        .from('restaurants')
        .select('id, name, is_active, restaurant_available')
        .eq('id', vendorId)
        .maybeSingle();

      if (!restaurantRow || !restaurantRow.is_active) {
        return res.status(400).json({
          success: false,
          message: 'This restaurant is not available right now.',
          error_code: 'VENDOR_UNAVAILABLE',
        });
      }

      if (restaurantRow.restaurant_available === false) {
        return res.status(400).json({
          success: false,
          message: 'This restaurant is currently closed.',
          error_code: 'VENDOR_CLOSED',
        });
      }

      // -- Coco and Crave: Instant Delivery is NOT allowed --
      // This restaurant only supports scheduled/slot delivery (arrives after 7 PM).
      // Reject any attempt to place an Instant Delivery order for this restaurant,
      // even if triggered via client-side manipulation.
      if (restaurantRow.name && restaurantRow.name.toLowerCase().includes('coco') && restaurantRow.name.toLowerCase().includes('crave')) {
        if (deliveryMode === 'instant' || deliverySlot === 'Instant Delivery') {
          return res.status(400).json({
            success: false,
            message: 'Coco and Crave does not support Instant Delivery. Orders arrive after 7 PM. Please select a delivery slot.',
            error_code: 'INSTANT_DELIVERY_NOT_SUPPORTED',
          });
        }
      }
    } else {
      // Legacy vendor table check
      const { data: vendorRow } = await supabase
        .from('vendors')
        .select('id, name, is_active')
        .eq('id', vendorId)
        .maybeSingle();

      if (!vendorRow || !vendorRow.is_active) {
        return res.status(400).json({
          success: false,
          message: 'This restaurant is not available right now.',
          error_code: 'VENDOR_UNAVAILABLE',
        });
      }
    }

    const { data: vendorSettings } = await supabase
      .from('vendor_settings')
      .select('*')
      .eq('vendor_id', vendorId)
      .maybeSingle();

    if (vendorSettings?.is_open === false || vendorSettings?.accepting_orders === false) {
      return res.status(400).json({
        success: false,
        message: 'This restaurant is not accepting orders right now.',
        error_code: 'VENDOR_CLOSED',
      });
    }
    
    // ========================================================================
    // VALIDATION: Ensure cart items exist and have required fields
    // ========================================================================
    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      console.error('SECURITY: Invalid cart items received');
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid cart items. Please refresh and try again.' 
      });
    }

    // ========================================================================
    // VALIDATION: Delivery slot is required and must be valid for cart items
    // ========================================================================
    const slotValidation = validateDeliverySlot(
      deliverySlot, cartItems, deliveryDate,
      req.body.orderMode || req.body.order_mode,
      req.body.slotInstanceId || req.body.slot_instance_id
    );
    if (!slotValidation.valid) {
      console.error('[CREATE-ORDER] Slot validation failed:', deliverySlot, '|', slotValidation.message);
      return res.status(400).json({
        success: false,
        message: slotValidation.message,
        error_code: 'SLOT_EXPIRED'
      });
    }

    const dateValidation = validateDeliveryDate(deliveryDate);
    if (!dateValidation.valid) {
      console.error('SECURITY: Invalid delivery date:', deliveryDate);
      return res.status(400).json({
        success: false,
        message: dateValidation.message
      });
    }

    // ========================================================================
    // VALIDATION: Room delivery fields
    // ========================================================================
    const VALID_HOSTEL_TYPES = ['girls', 'boys'];
    let serverRoomDeliveryCharge = 0;

    if (deliveryType === 'room') {
      if (!hostelType || !VALID_HOSTEL_TYPES.includes(hostelType)) {
        return res.status(400).json({ success: false, message: 'Invalid hostel type for room delivery.' });
      }
      if (!hostelName || !hostelName.trim()) {
        return res.status(400).json({ success: false, message: 'Hostel name is required for room delivery.' });
      }

      // Room delivery charge will be computed after item verification
      // (quantity-based: ≤4 items → ₹19, >4 items → ₹29). DO NOT trust the
      // client-supplied roomDeliveryCharge.
    }

    // ELIGIBILITY CHECK for room delivery: reject order if no eligible online partner matches gender
    // This is a HARD REQUIREMENT � room delivery MUST have an eligible online partner.
    // This check also covers Instant + Room Delivery (delivery_mode=instant, delivery_type=room).
    if (deliveryType === 'room') {
      const requiredPartnerGender = hostelType === 'girls' ? 'female' : 'male';
      const { data: eligiblePartners } = await supabase
        .from('partners')
        .select('id')
        .eq('active', true)
        .eq('is_online', true)
        .eq('gender', requiredPartnerGender)
        .limit(1);

      if (!eligiblePartners || eligiblePartners.length === 0) {
        const genderLabel = hostelType === 'girls' ? 'girl' : 'boy';
        return res.status(503).json({
          success: false,
          message: `No ${genderLabel} delivery partners available at this moment. Try Normal Delivery.`,
          error_code: 'NO_ROOM_DELIVERY_PARTNER',
          hostelType,
        });
      }
    }

    // ========================================================================
    // VALIDATION: Block Delivery (NEW) + load DB-driven charge config.
    // The block + its fee are resolved from the delivery_blocks table (never
    // from the client). Block delivery needs a partner, but — unlike Room —
    // is NOT gender-restricted (a block is an academic location, not a hostel),
    // so any active+online partner can fulfil it.
    // The order's college is resolved + validated against the restaurant's
    // allocation here (see resolveOrderCollegeId); charge config is per-college.
    // ========================================================================
    const collegeResolution = await resolveOrderCollegeId({
      isRestaurantUUID,
      vendorId,
      requestedCollegeId: bodyCollegeId || bodyCollegeIdSnake,
    });
    if (!collegeResolution.ok) {
      return res.status(400).json({ success: false, message: collegeResolution.error, error_code: collegeResolution.code });
    }
    const orderCollegeId = collegeResolution.collegeId;
    // Enforce the restaurant's per-college Open/Closed status (owner toggle).
    // Gates NEW orders only — already-confirmed orders are never affected.
    if (isRestaurantUUID) {
      const openForCollege = await collegeAllocation.isRestaurantOpenForCollege(supabase, vendorId, orderCollegeId);
      if (!openForCollege) {
        return res.status(409).json({
          success: false, error: 'Conflict', error_code: 'RESTAURANT_CLOSED_FOR_COLLEGE',
          message: 'This restaurant is currently closed for the selected college. Please try again later.',
        });
      }
    }
    const chargeConfig = await pricingConfig.loadChargeConfig(orderCollegeId);
    let selectedBlock = null;

    if (deliveryType === 'block') {
      if (!deliveryBlock || !String(deliveryBlock).trim()) {
        return res.status(400).json({ success: false, message: 'Please select a delivery block.' });
      }
      selectedBlock = await pricingConfig.loadBlockByName(orderCollegeId, deliveryBlock);
      if (!selectedBlock) {
        return res.status(400).json({
          success: false,
          message: 'The selected block is not available. Please choose another.',
          error_code: 'BLOCK_UNAVAILABLE',
        });
      }
      const { data: blockPartners } = await supabase
        .from('partners')
        .select('id')
        .eq('active', true)
        .eq('is_online', true)
        .limit(1);
      if (!blockPartners || blockPartners.length === 0) {
        return res.status(503).json({
          success: false,
          message: 'No delivery partners are available at this moment. Please try Normal Delivery.',
          error_code: 'NO_BLOCK_DELIVERY_PARTNER',
        });
      }
    }

    // ========================================================================
    // VALIDATION: Slot active (vendor settings + NIVA uses partner pool)
    // ========================================================================
    const isLunchSlot = deliverySlot === DELIVERY_SLOTS.SLOT_12_2;
    const isEveningSlot = deliverySlot === DELIVERY_SLOTS.SLOT_630_9;

    if (isLunchSlot && vendorSettings?.lunch_slot_active === false) {
      return res.status(400).json({
        success: false,
        message: 'Lunch slot is unavailable for this restaurant.',
        error_code: 'SLOT_UNAVAILABLE',
      });
    }
    if (isEveningSlot && vendorSettings?.evening_slot_active === false) {
      return res.status(400).json({
        success: false,
        message: 'Evening slot is unavailable for this restaurant.',
        error_code: 'SLOT_UNAVAILABLE',
      });
    }

    if (vendorId === vendorCatalog.DEFAULT_VENDOR_ID) {
      try {
        const { data: activePartners } = await supabase
          .from('partners')
          .select('lunch_slot_active, evening_slot_active')
          .eq('active', true);

        if (activePartners && activePartners.length > 0) {
          if (isLunchSlot && !activePartners.some((p) => p.lunch_slot_active !== false)) {
            return res.status(400).json({
              success: false,
              message: 'The selected time slot is currently unavailable. Please try another slot.',
              error_code: 'SLOT_UNAVAILABLE',
            });
          }
          if (isEveningSlot && !activePartners.some((p) => p.evening_slot_active !== false)) {
            return res.status(400).json({
              success: false,
              message: 'The selected time slot is currently unavailable. Please try another slot.',
              error_code: 'SLOT_UNAVAILABLE',
            });
          }
        }
      } catch (slotError) {
        console.error('Error checking slot availability:', slotError);
      }
    }

    // ========================================================================
    // VALIDATION: Check room delivery availability per slot
    // ========================================================================
    if (deliveryType === 'room') {
      if (isLunchSlot && vendorSettings?.lunch_room_delivery_active === false) {
        return res.status(400).json({
          success: false,
          message: 'Room delivery is unavailable for the lunch slot at this restaurant.',
          error_code: 'ROOM_DELIVERY_UNAVAILABLE',
        });
      }
      if (isEveningSlot && vendorSettings?.evening_room_delivery_active === false) {
        return res.status(400).json({
          success: false,
          message: 'Room delivery is unavailable for the evening slot at this restaurant.',
          error_code: 'ROOM_DELIVERY_UNAVAILABLE',
        });
      }

      try {
        const { data: activePartners } = await supabase
          .from('partners')
          .select('lunch_room_delivery_active, evening_room_delivery_active')
          .eq('active', true);

        if (activePartners && activePartners.length > 0) {
          if (isLunchSlot) {
            const anyHasLunchRoom = activePartners.some(p => p.lunch_room_delivery_active !== false);
            if (!anyHasLunchRoom) {
              return res.status(400).json({
                success: false,
                message: 'Room delivery is currently unavailable for the lunch slot. Please choose normal delivery or try the evening slot.',
                error_code: 'ROOM_DELIVERY_UNAVAILABLE'
              });
            }
          } else {
            const anyHasEveningRoom = activePartners.some(p => p.evening_room_delivery_active !== false);
            if (!anyHasEveningRoom) {
              return res.status(400).json({
                success: false,
                message: 'Room delivery is currently unavailable for the evening slot. Please choose normal delivery or try the lunch slot.',
                error_code: 'ROOM_DELIVERY_UNAVAILABLE'
              });
            }
          }
        }
      } catch (roomSlotErr) {
        console.error('Error checking room delivery availability:', roomSlotErr);
      }
    }

    // ========================================================================
    // VALIDATION: Check stock toggles (fast foods / biryani)
    // ========================================================================
    let stockFastFoodsActive = vendorSettings?.fast_foods_active !== false;
    let stockBiryaniActive = vendorSettings?.biryani_active !== false;
    if (vendorId === vendorCatalog.DEFAULT_VENDOR_ID) {
      try {
        const { data: activePartners } = await supabase
          .from('partners')
          .select('fast_foods_active, biryani_active')
          .eq('active', true);

        if (activePartners && activePartners.length > 0) {
          stockFastFoodsActive = activePartners.some((p) => p.fast_foods_active !== false);
          stockBiryaniActive = activePartners.some((p) => p.biryani_active !== false);
        }
      } catch (stockErr) {
        console.error('Error checking stock toggles:', stockErr);
      }
    }

    // Validate each cart item has required fields
    for (const item of cartItems) {
      if (!item.id || !item.quantity || item.quantity < 1) {
        console.error('SECURITY: Invalid cart item structure:', item);
        return res.status(400).json({ 
          success: false, 
          message: 'Invalid cart item. Please refresh your cart.' 
        });
      }
    }

    // ========================================================================
    // FETCH ACTUAL PRICES FROM SERVER CATALOG - Never trust client prices
    // ========================================================================
    let serverCalculatedTotal = 0;
    const verifiedItems = [];

    console.log(`[CREATE-ORDER] Processing ${cartItems.length} cart items for vendor: ${vendorId}`);

    for (const cartItem of cartItems) {
      console.log(`[CREATE-ORDER] Processing cart item:`, JSON.stringify({ id: cartItem.id, name: cartItem.name, type: cartItem.productType || cartItem.type, quantity: cartItem.quantity }));
      
      let productData = null;

      // First, try to find product in server-side catalog by ID and type
      productData = await getProductFromCatalog(
        cartItem.id,
        cartItem.productType || cartItem.type,
        vendorId
      );

      if (!productData && cartItem.name) {
        console.log(`[CREATE-ORDER] Product not found by ID, trying name lookup: ${cartItem.name}`);
        productData = await getProductByName(cartItem.name, vendorId);
      }

      // If product still not found, reject the order
      if (!productData) {
        console.error(`[CREATE-ORDER] SECURITY: Product not found - ID: ${cartItem.id}, Name: ${cartItem.name}, Type: ${cartItem.productType}, VendorId: ${vendorId}`);
        console.error(`[CREATE-ORDER] Cart item full data:`, JSON.stringify(cartItem));
        return res.status(400).json({ 
          success: false, 
          message: `Product "${cartItem.name || cartItem.id}" not found in catalog. Please refresh your cart.` 
        });
      }

      // SECURITY: Check if product is out of stock (static or dynamic toggle)
      const isBiryaniCategory = productData.category === 'Biryani';
      const isFastFood = !isBiryaniCategory; // All non-biryani items are "fast foods"
      const dynamicOutOfStock = (isBiryaniCategory && !stockBiryaniActive) || (isFastFood && !stockFastFoodsActive);

      if (dynamicOutOfStock) {
        console.error(`SECURITY: Out of stock product in cart - ${productData.name} (dynamic toggle off)`);
        return res.status(400).json({
          success: false,
          message: `"${productData.name}" is currently out of stock and cannot be ordered. Please remove it from your cart.`
        });
      }

      // Calculate item total using SERVER price (not client price)
      const serverPrice = parseFloat(productData.price);
      const quantity = parseInt(cartItem.quantity);
      const itemTotal = serverPrice * quantity;

      serverCalculatedTotal += itemTotal;

      // Store verified item with SERVER price for order creation
      verifiedItems.push({
        id: productData.id,
        name: productData.name,
        price: serverPrice,
        quantity: quantity,
        total: itemTotal,
        productType: cartItem.productType || productData.type || 'fastfood',
        image: productData.image || cartItem.image,
        type: cartItem.type || productData.type,
        vendorId,
      });
    }

    // ========================================================================
    // AVAILABILITY GATING: Check restaurant open/closed and item stock
    // Validates: Requirements 10.3, 10.4, 10.5, 6.5
    // ========================================================================
    {
      // Use the item UUIDs already resolved from the catalog � never match by name
      // (matching by name across all restaurants could falsely block an item
      //  that is in-stock at the target restaurant but out-of-stock elsewhere)
      const verifiedItemIds = verifiedItems.map(item => item.id).filter(Boolean);

      if (verifiedItemIds.length > 0) {
        const { data: dbMenuItems, error: menuLookupError } = await supabase
          .from('menu_items')
          .select('id, restaurant_id')
          .in('id', verifiedItemIds);

        // Only enforce gating if menu_items exist in the new restaurants system
        if (!menuLookupError && dbMenuItems && dbMenuItems.length > 0) {
          // Determine the restaurant_id from items → check restaurant open/closed
          const restaurantIds = [...new Set(dbMenuItems.map(mi => mi.restaurant_id).filter(Boolean))];
          if (restaurantIds.length === 1) {
            const { data: restaurant, error: restError } = await supabase
              .from('restaurants')
              .select('id, restaurant_available')
              .eq('id', restaurantIds[0])
              .single();
            if (!restError && restaurant && restaurant.restaurant_available === false) {
              return res.status(409).json({
                success: false,
                error: 'Conflict',
                message: 'Restaurant is currently closed'
              });
            }
          }
        }
      }

      // College-specific pricing + availability (override else base in_stock).
      // Applies the selected college's effective prices to every line item and
      // rejects any item unavailable in that college. ONE shared menu.
      const college = await collegeMenu.applyCollegePricing(supabase, verifiedItems, orderCollegeId);
      verifiedItems.length = 0;
      verifiedItems.push(...college.items);
      serverCalculatedTotal = college.total;
      if (college.unavailable.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'Conflict',
          message: `Items unavailable: ${college.unavailable.join(', ')}`
        });
      }
    }

    // -- Room delivery charge: quantity-based (server-authoritative) ----------
    if (deliveryType === 'room') {
      const totalItems = pricing.calculatePacketCount(verifiedItems);
      // Use DB-configured fees when available (migration 035); fall back to
      // the hardcoded pricing.js constants for backward compatibility.
      const roomStd = Number(chargeConfig.room_delivery_fee_standard);
      const roomPrm = Number(chargeConfig.room_delivery_fee_premium);
      serverRoomDeliveryCharge = totalItems <= pricing.NIVA_FOODS_QUANTITY_THRESHOLD
        ? (Number.isFinite(roomStd) ? roomStd : pricing.getNivaFoodsRoomDeliveryCharge(totalItems))
        : (Number.isFinite(roomPrm) ? roomPrm : pricing.getNivaFoodsRoomDeliveryCharge(totalItems));
      console.log(`[CREATE-ORDER] Room delivery: ${totalItems} item(s) -> Rs.${serverRoomDeliveryCharge} (client sent Rs.${roomDeliveryCharge})`);
    }

    // ========================================================================
    // APPLY COUPON (if any) � server-authoritative via shared couponEngine
    // Supports food discounts AND Free Room Delivery with restaurant/cuisine/
    // min-order/usage eligibility. The client is never the authority.
    // ========================================================================
    let discountAmount = 0;
    let appliedCoupon = null;
    const originalRoomDeliveryCharge = serverRoomDeliveryCharge;
    let couponFreeRoomDelivery = false;
    let couponRoomDiscount = 0;
    let couponWaiveGst = false;

    const couponResult = await applyCouponServerSide(supabase, {
      couponCode,
      verifiedItems,
      serverCalculatedTotal,
      deliveryType,
      roomDeliveryCharge: serverRoomDeliveryCharge,
      customerId,
      collegeId: orderCollegeId,
    });

    if (couponResult.error) {
      // Coupon supplied but invalid � reject so the customer is not charged the
      // normal fee after a coupon was shown as applied.
      return res.status(400).json({
        success: false,
        message: couponResult.error.message,
        error_code: 'COUPON_INVALID',
      });
    }

    if (couponResult.applied) {
      discountAmount = couponResult.discountAmount || 0;
      appliedCoupon = couponResult.appliedCoupon;
      couponWaiveGst = couponResult.waiveGst === true;
      if (couponResult.freeRoomDelivery) {
        couponFreeRoomDelivery = true;
        couponRoomDiscount = couponResult.roomDeliveryDiscount || 0;
        serverRoomDeliveryCharge = couponResult.finalRoomDeliveryCharge; // zeroed room fee
      }
    }

    // ========================================================================
    // CALCULATE FINAL AMOUNT - Server-side only (includes room delivery charge)
    // ========================================================================
    const foodSubtotal = Math.max(serverCalculatedTotal - discountAmount, 0);
    // Prepaid charge = prepaid% of food subtotal + flat platform fee (both now
    // sourced from charge_config, defaulting to 3% + Rs.9). A "Waive GST" coupon
    // removes BOTH components entirely.
    const prepaidCharge = pricing.calculatePrepaidCharge(
      foodSubtotal,
      pricingConfig.toPrepaidOpts(chargeConfig, { waiveGst: couponWaiveGst })
    );
    // PROMOTIONAL WAIVER (fixed, every order): the prepaid percentage charge —
    // historically the "GST" component — is ALWAYS ₹0, regardless of the
    // per-college charge_config percent. This is the "GST FREE" promotion shown
    // on the cart; it guarantees an old Admin Price Controller value can never
    // silently reintroduce a GST charge into the Razorpay amount. The flat
    // platform fee is a SEPARATE, preserved charge (not waived).
    const prepaidPercentCharge = 0;
    const platformFee = prepaidCharge.platformFee;

    // -- Block Delivery charge: server-computed from packet count (sum of cart
    //    quantities). Never trusts a client-supplied charge or packet count. ---
    const packetCount = pricing.calculatePacketCount(verifiedItems);
    const blockDeliveryCharge = deliveryType === 'block'
      ? pricing.calculateBlockDeliveryCharge(selectedBlock, packetCount)
      : 0;

    // -- GST + Handling (config-driven; default OFF → 0, so no line appears
    //    until an admin enables them). A Waive GST coupon also zeroes GST. ------
    // PROMOTIONAL WAIVER (fixed, every order): GST is ALWAYS ₹0 — the "GST FREE"
    // promotion shown as "₹9 FREE" on the cart — regardless of charge_config
    // (gst_enabled / gst_percent). A configured GST can never be reintroduced
    // into the payable/Razorpay amount.
    const gstAmount = 0;
    const handlingCharge = pricing.calculateHandlingCharge({
      enabled: chargeConfig.handling_enabled,
      amount: chargeConfig.handling_amount,
    });

    const finalAmount = foodSubtotal + serverRoomDeliveryCharge + blockDeliveryCharge
      + prepaidPercentCharge + platformFee + gstAmount + handlingCharge;

    if (finalAmount <= 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid order amount. Please try again.' 
      });
    }

    // ========================================================================
    // RESOLVE RESTAURANT ID from line items (single-restaurant constraint)
    // ========================================================================
    const { restaurantId: resolvedRestaurantId, error: restaurantError } =
      await resolveRestaurantFromItems(verifiedItems);

    if (restaurantError) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: restaurantError
      });
    }

    // -- Per-restaurant slot availability (restaurant-disabled slot) ----------
    // Independently re-check, immediately before creating the order, that this
    // restaurant still has the selected scheduled slot enabled. Never trusts
    // client-sent availability. The DB trigger trg_orders_slot_guard is the
    // race-safe backstop; this surfaces a clean 409 early. (bug fix: 042)
    {
      const slotCheck = await slotService.assertRestaurantSlotAvailable({
        supabase,
        restaurantId: resolvedRestaurantId,
        slotInstanceId: req.body.slot_instance_id || req.body.slotInstanceId,
        orderMode: req.body.order_mode || req.body.orderMode,
      });
      if (!slotCheck.ok) {
        return res.status(slotCheck.status).json({
          success: false,
          error_code: slotCheck.error_code,
          message: slotCheck.message,
        });
      }
    }

    // ========================================================================
    // NIVA WALLET REDEMPTION (prepaid only) — server-authoritative
    // ------------------------------------------------------------------------
    // A 1:1 deduction applied AFTER all pricing above. Existing percentage
    // charges, platform fee, delivery charges and coupon math are unchanged;
    // only the online payable amount drops. food_amount (restaurant earning)
    // and every settlement/payout column stay exactly the same, so restaurant
    // and partner settlements are never affected.
    //
    // The actual balance is only DEBITED after the payment is captured and the
    // order row exists (see lib/paymentService.js → wallet_settle_hold). Here we
    // just place an atomic reservation so two concurrent checkouts can't spend
    // the same money, and an abandoned/failed payment never deducts.
    // ========================================================================
    let walletRedeemRupees = 0;
    let razorpayAmountPaise = Math.round(finalAmount * 100);

    if (useWallet && customerId) {
      const summary = await walletService.getWalletSummary(supabase, customerId);
      const redemption = walletService.computeRedemption({
        requestedRedeemRupees: walletRedeem,
        finalAmountRupees: finalAmount,
        summary,
      });
      if (redemption.redeemPaise > 0) {
        walletRedeemRupees = redemption.redeemRupees;
        razorpayAmountPaise = redemption.netAmountPaise;
      }
    }

    const netFinalAmount = razorpayAmountPaise / 100;

    // ========================================================================
    // CREATE RAZORPAY ORDER with server-calculated amount (net of wallet)
    // ========================================================================
    const receiptId = `rcpt_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    
    const razorpayOptions = {
      amount: razorpayAmountPaise, // Convert to paise (already net of wallet)
      currency: 'INR',
      receipt: receiptId,
      payment_capture: 1, // Auto capture
      notes: {
        customer_id: customerId || 'guest',
        items_count: verifiedItems.length,
        original_total: serverCalculatedTotal,
        discount: discountAmount,
        wallet_redeem: walletRedeemRupees,
        coupon_code: appliedCoupon?.code || '',
        delivery_type: deliveryType || 'normal',
        room_delivery_charge: serverRoomDeliveryCharge
      }
    };
    
    const razorpayOrder = await razorpay.orders.create(razorpayOptions);

    // ------------------------------------------------------------------------
    // RESERVE the wallet amount against this Razorpay order (atomic + idempotent).
    // If the balance changed concurrently (another tab/device already spent it),
    // the reserve fails and we refuse to charge the reduced amount — the client
    // refreshes and retries. The unpaid Razorpay order simply expires.
    // ------------------------------------------------------------------------
    if (walletRedeemRupees > 0) {
      const reserveExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const reserveResult = await walletService.reserveForCheckout(supabase, {
        customerId,
        amountPaise: Math.round(walletRedeemRupees * 100),
        razorpayOrderId: razorpayOrder.id,
        expiresAt: reserveExpiry,
      });
      if (!reserveResult.ok) {
        return res.status(409).json({
          success: false,
          message: 'Your wallet balance changed. Please review your wallet amount and try again.',
          error_code: 'WALLET_CONFLICT',
        });
      }
    }

    // ========================================================================
    // LOOK UP RESTAURANT NAME for vendor attribution in orders
    // ========================================================================
    let resolvedVendorName = null;
    if (resolvedRestaurantId) {
      const { data: restaurantRow } = await supabase
        .from('restaurants')
        .select('name')
        .eq('id', resolvedRestaurantId)
        .single();
      resolvedVendorName = restaurantRow?.name || null;
    }

    // ========================================================================
    // STORE PENDING ORDER for verification during payment callback
    // ========================================================================
    const { data: pendingOrder, error: pendingError } = await supabase
      .from('pending_orders')
      .upsert({
        razorpay_order_id: razorpayOrder.id,
        vendor_id: vendorId,
        customer_id: customerId || null,
        items: JSON.stringify(verifiedItems),
        original_amount: serverCalculatedTotal,
        discount_amount: discountAmount,
        // final_amount = what Razorpay actually collects = full total minus the
        // wallet redemption. The amount-integrity check compares the captured
        // paise to THIS value, so it stays correct with wallet applied.
        final_amount: netFinalAmount,
        // Only reference the wallet_redeem column when it is actually used. A
        // customer can only have a redeemable balance AFTER migration 021 (which
        // adds this column), so the normal no-wallet path never touches it and
        // keeps working even if 021 hasn't been applied yet.
        ...(walletRedeemRupees > 0 ? { wallet_redeem: walletRedeemRupees } : {}),
        coupon_code: appliedCoupon?.code || null,
        delivery_slot: deliverySlot,
        delivery_date: deliveryDate,
        delivery_mode: deliveryMode || null,
        // Slot delivery (additive; null for Available-Now/legacy)
        order_mode: req.body.orderMode || req.body.order_mode || null,
        slot_instance_id: req.body.slotInstanceId || req.body.slot_instance_id || null,
        delivery_type: deliveryType || 'normal',
        hostel_type: deliveryType === 'room' ? hostelType : null,
        hostel_name: deliveryType === 'room' ? hostelName : null,
        room_number: deliveryType === 'room' ? (roomNumber || null) : null,
        room_delivery_charge: serverRoomDeliveryCharge,
        // Block Delivery snapshot (migration 023)
        delivery_block: deliveryType === 'block' ? selectedBlock.name : null,
        block_delivery_charge: blockDeliveryCharge,
        number_of_packets: deliveryType === 'block' ? packetCount : null,
        // GST + handling snapshot (config-driven)
        gst_amount: gstAmount,
        gst_percent: chargeConfig.gst_enabled ? chargeConfig.gst_percent : 0,
        handling_charge: handlingCharge,
        college_id: orderCollegeId,
        charge_config_version: chargeConfig.version,
        coupon_free_room_delivery: couponFreeRoomDelivery,
        coupon_room_discount: couponRoomDiscount,
        original_room_delivery_charge: originalRoomDeliveryCharge,
        coupon_waive_gst: couponWaiveGst,
        prepaid_percent_charge: prepaidPercentCharge,
        platform_fee: platformFee,
        pricing_version: pricing.PRICING_VERSION,
        restaurant_id: resolvedRestaurantId || null,
        vendor_name: resolvedVendorName,
        status: 'pending',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() // 30 min expiry
      }, {
        onConflict: 'razorpay_order_id'
      })
      .select()
      .single();

    if (pendingError) {
      console.error('[CREATE-ORDER] CRITICAL: pending_orders upsert failed:', pendingError.message);
      return res.status(500).json({
        success: false,
        message: 'Could not prepare your order for payment. Please try again.',
        error_code: 'PENDING_ORDER_FAILED',
      });
    }

    // ========================================================================
    // RETURN ORDER DETAILS - Amount shown is server-calculated
    // ========================================================================
    console.log(` Secure order created: ${razorpayOrder.id} | Amount: Rs. ${finalAmount} (from DB)`);

    res.json({
      success: true,
      key: razorpayKeyId, // CRITICAL: frontend must use THIS key to open checkout
      order: {
        id: razorpayOrder.id,
        amount: razorpayOrder.amount, // In paise (net of wallet)
        amountInRupees: netFinalAmount,  // For display (net of wallet)
        currency: razorpayOrder.currency,
        receipt: razorpayOrder.receipt
      },
      pricing: {
        originalTotal: serverCalculatedTotal,
        discount: discountAmount,
        foodSubtotal,
        roomDeliveryCharge: serverRoomDeliveryCharge,
        blockDeliveryCharge,                 // Block Delivery fee (0 unless block)
        deliveryBlock: deliveryType === 'block' ? selectedBlock.name : null,
        packetCount: deliveryType === 'block' ? packetCount : undefined,
        gstAmount,                           // 0 unless GST enabled by admin
        gstPercent: chargeConfig.gst_enabled ? chargeConfig.gst_percent : 0,
        handlingCharge,                      // 0 unless handling enabled by admin
        prepaidPercentCharge,
        platformFee,
        grossAmount: finalAmount,            // total before wallet redemption
        walletRedeem: walletRedeemRupees,    // wallet applied (server-authoritative)
        finalAmount: netFinalAmount,         // payable after wallet redemption
        couponApplied: appliedCoupon?.code || null
      },
      verifiedItems: verifiedItems // Send back verified items for display
    });
    
  } catch (error) {
    console.error('Error creating secure payment order:', error.message);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to create payment order. Please try again.', 
      error: error.message
    });
  }
});

/**
 * Payment verify (backup) � webhook is source of truth (lib/paymentVerifyHandler.js)
 */
app.post('/api/payment/verify', paymentLimiter, (req, res) =>
  handlePaymentVerify(req, res, { razorpay, razorpayKeySecret })
);
app.post('/api/orders/verify-payment', paymentLimiter, (req, res) =>
  handlePaymentVerify(req, res, { razorpay, razorpayKeySecret })
);

/**
 * ============================================================================
 * PAYMENT RECONCILIATION — browser-independent safety net
 * ----------------------------------------------------------------------------
 * Scheduled trigger (Vercel Cron in vercel.json, or any external scheduler).
 * Finds captured Razorpay payments whose NIVA order was never created and
 * replays the idempotent order creator. Secured by a shared secret
 * (CRON_SECRET / RECONCILE_CRON_SECRET) inside the handler — never anonymous.
 * Vercel Cron issues GET; POST is accepted for manual/external schedulers.
 *
 * NOTE: declared BEFORE '/api/payment/:paymentId' so the literal 'reconcile'
 * path is not swallowed by that parameterised route.
 * ============================================================================
 */
app.get('/api/payment/reconcile', (req, res) => handleReconcileCron(req, res, { razorpay }));
app.post('/api/payment/reconcile', (req, res) => handleReconcileCron(req, res, { razorpay }));

app.get('/api/payment/:paymentId', authenticateToken, async (req, res) => {
  try {
    const { paymentId } = req.params;
    const payment = await razorpay.payments.fetch(paymentId);
    res.json({ success: true, payment });
  } catch (error) {
    console.error('Error fetching payment:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch payment details', error: error.message });
  }
});

/**
 * ============================================================================
 * PAYMENT RECOVERY ENDPOINT
 * ============================================================================
 * Called by the frontend when it detects a pending payment that wasn't verified
 * (e.g., browser crash, network failure during verify call).
 * Checks Razorpay API for actual payment status and creates the order if captured.
 * ============================================================================
 */
app.post('/api/payment/recover', paymentLimiter, authenticateToken, (req, res) =>
  handlePaymentRecover(req, res, { razorpay })
);

/**
 * Razorpay webhook � source of truth (lib/paymentWebhookHandler.js)
 * On Vercel, vercel.json routes this path to api/payment/webhook.js instead.
 * Locally (and if that route is removed) this Express handler serves it, with
 * express.raw({ type: 'application/json' }) applied to the webhook paths BEFORE
 * express.json() (see the WEBHOOK_PATHS middleware near the top of this file) so
 * the handler verifies the signature against the exact raw bytes Razorpay signed.
 */
app.post('/api/payment/webhook', (req, res) => handleRazorpayWebhook(req, res, { razorpay }));
app.post('/api/webhook/razorpay', (req, res) => handleRazorpayWebhook(req, res, { razorpay }));

/**
 * Admin reconciliation dashboard data (read-only). Lists payment intents and
 * their order state from the payment_reconciliation view, newest first. Supports
 * ?state=paid_no_order|amount_mismatch|awaiting_or_stuck|order_created and
 * ?limit=. Admin-authenticated only.
 */
app.get('/api/admin/payments/reconciliation', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { state } = req.query;
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);

    let query = supabase
      .from('payment_reconciliation')
      .select('*')
      .order('intent_created_at', { ascending: false })
      .limit(limit);

    if (state) query = query.eq('reconciliation_state', state);

    const { data, error } = await query;
    if (error) {
      // View missing (migration 025 not applied yet) → clear, actionable message.
      if (error.code === '42P01') {
        return res.status(503).json({
          success: false,
          message: 'Reconciliation view not found. Apply migration 025_payment_reliability_idempotency.sql.',
        });
      }
      console.error('[ADMIN-RECON] query failed:', error.message);
      return res.status(500).json({ success: false, message: 'Could not load reconciliation data.' });
    }

    const rows = data || [];
    const counts = rows.reduce((acc, r) => {
      acc[r.reconciliation_state] = (acc[r.reconciliation_state] || 0) + 1;
      return acc;
    }, {});

    return res.json({ success: true, counts, count: rows.length, rows });
  } catch (e) {
    console.error('[ADMIN-RECON] unhandled:', e.message);
    return res.status(500).json({ success: false, message: 'Could not load reconciliation data.' });
  }
});

/**
 * Admin-initiated safe retry of order finalization for ONE Razorpay order.
 * Idempotent: verifies the real capture status with Razorpay and replays the
 * shared creator (returns the existing order if one already exists). Never marks
 * a payment paid without Razorpay confirmation; amount mismatches and dedicated
 * flows are flagged, not forced. Every attempt is audited in payment_issues.
 */
app.post('/api/admin/payments/:razorpayOrderId/retry', authenticateToken, requireRole('admin'), async (req, res) => {
  const { razorpayOrderId } = req.params;
  try {
    if (!razorpayOrderId) {
      return res.status(400).json({ success: false, message: 'razorpayOrderId is required' });
    }

    const result = await reconcileSingle({ razorpay, razorpayOrderId, source: 'admin_retry' });

    // Audit trail: who retried what, and the outcome.
    await recordPaymentIssue({
      paymentId: result.paymentId || null,
      razorpayOrderId,
      issueType: 'admin_retry',
      detail: { admin_id: req.user?.id || null, action: result.action, order_id: result.orderId || null },
    });

    const ok = result.action === 'recovered' || result.action === 'already_ordered';
    return res.status(ok ? 200 : 202).json({ success: ok, result });
  } catch (e) {
    console.error('[ADMIN-RETRY] unhandled:', e.message);
    return res.status(500).json({ success: false, message: 'Retry failed', error: e.message });
  }
});

// Create Order (backward-compatible fallback — primary flow now uses /api/payment/verify)
// SECURITY: Protected - Only authenticated users can create orders
app.post('/api/orders', orderLimiter, authenticateToken, async (req, res) => {
  try {
    const { 
      customer_id, 
      customer_name, 
      customer_email, 
      customer_phone, 
      customer_college, 
      items, 
      total_amount, 
      status, 
      order_date,
      payment_id,
      payment_method,
      delivery_slot,
      delivery_date
    } = req.body;
    
    console.log('Order creation request received:', {
      customer_id,
      customer_name,
      customer_email,
      items_type: typeof items,
      items_length: Array.isArray(items) ? items.length : 'not an array',
      total_amount,
      status,
      payment_id,
      payment_method
    });
    
    if (!customer_id || !items || !total_amount) {
      return res.status(400).json({ success: false, message: 'Missing required fields' });
    }

    // Duplicate guard: if payment_id exists, check if order was already created
    // (e.g., by the /api/payment/verify endpoint)
    if (payment_id) {
      const { data: existingOrder } = await supabase
        .from('orders')
        .select('id')
        .eq('payment_id', payment_id)
        .single();

      if (existingOrder) {
        console.log(`ℹ️ Order already exists for payment_id ${payment_id} — returning existing order`);
        return res.json({ success: true, order: existingOrder, duplicate: true });
      }
    }

    // Ensure items is properly formatted (handle both array and string)
    const itemsData = typeof items === 'string' ? items : JSON.stringify(items);

    // ========================================================================
    // RESOLVE RESTAURANT ID from line items (single-restaurant constraint)
    // ========================================================================
    const parsedItemsForResolver = typeof items === 'string' ? JSON.parse(items) : items;
    const { restaurantId: resolvedRestaurantId, error: restaurantError } =
      await resolveRestaurantFromItems(parsedItemsForResolver);

    if (restaurantError) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: restaurantError
      });
    }

    // -- Per-restaurant slot availability (restaurant-disabled slot) ----------
    // Independently re-check, immediately before creating the order, that this
    // restaurant still has the selected scheduled slot enabled. Never trusts
    // client-sent availability. The DB trigger trg_orders_slot_guard is the
    // race-safe backstop; this surfaces a clean 409 early. (bug fix: 042)
    {
      const slotCheck = await slotService.assertRestaurantSlotAvailable({
        supabase,
        restaurantId: resolvedRestaurantId,
        slotInstanceId: req.body.slot_instance_id || req.body.slotInstanceId,
        orderMode: req.body.order_mode || req.body.orderMode,
      });
      if (!slotCheck.ok) {
        return res.status(slotCheck.status).json({
          success: false,
          error_code: slotCheck.error_code,
          message: slotCheck.message,
        });
      }
    }

    // Determine status and delivery_type for hostel delivery orders
    const deliveryType = req.body.delivery_type || req.body.deliveryType || 'normal';
    const { status: resolvedStatus, deliveryType: resolvedDeliveryType } =
      resolveOrderStatusAndDeliveryType(deliveryType, status || 'placed');

    // Insert order into database
    const { data, error } = await supabase
      .from('orders')
      .insert([{
        customer_id,
        customer_name,
        customer_email,
        customer_phone,
        customer_college,
        items: itemsData,
        total_amount,
        status: resolvedStatus,
        order_date: order_date || new Date().toISOString(),
        placed_at: new Date().toISOString(),
        payment_id: payment_id || null,
        payment_method: payment_method || null,
        delivery_slot: delivery_slot || null,
        delivery_date: delivery_date || null,
        delivery_type: resolvedDeliveryType,
        restaurant_id: resolvedRestaurantId || null,
        // Slot delivery (additive; null for Available-Now / legacy orders). When
        // order_mode='scheduled' + slot_instance_id is set, the DB trigger
        // trg_orders_slot_guard atomically reserves capacity and fills the slot
        // snapshot, rejecting the insert if the slot is full/started/inactive.
        order_mode: req.body.order_mode || req.body.orderMode || null,
        slot_instance_id: req.body.slot_instance_id || req.body.slotInstanceId || null,
      }])
      .select()
      .single();

    if (error) {
      console.error('Error creating order:', error);
      console.error('Error details:', JSON.stringify(error, null, 2));
      return res.status(500).json({ success: false, message: 'Failed to create order', error: error.message });
    }
    
    console.log('Order created successfully in database:', { 
      orderId: data?.id, 
      status: data?.status,
    });

    // Send emails to customer, admin, and partner using new template system (non-blocking)
    const orderData = {
      orderId: data.id.slice(0, 8).toUpperCase(),
      customer_name,
      customer_email,
      customer_phone,
      customer_college,
      total_amount,
      items: Array.isArray(items) ? items : JSON.parse(items),
      partner_phone: 'Contact Soon'
    };
    
    // Send emails in background without waiting
    sendEmailsToAll('orderPlaced', orderData).catch(emailError => {
      console.error('Email sending failed:', emailError.message);
    });

    // Also trigger targeted restaurant + partner notifications based on order type.
    // AWAITED so the FCM push completes before the serverless function returns.
    if (data.restaurant_id) {
      // NIVA Foods order (Normal or Room Delivery) � notify restaurant owner + eligible partners
      await notifyNivaFoodsOrderPlaced(data).catch(err => {
        console.error('[NOTIFY] legacy /api/orders notifyNivaFoodsOrderPlaced failed (non-fatal):', err.message);
      });
    } else if (data.delivery_type === 'room') {
      // NIVA Deliveries (external room delivery, no restaurant) � notify eligible partners
      await notifyNivaDeliveriesOrderPlaced(data).catch(err => {
        console.error('[NOTIFY] legacy /api/orders notifyNivaDeliveriesOrderPlaced failed (non-fatal):', err.message);
      });
    }

    res.json({ success: true, order: data });
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({ success: false, message: 'Failed to create order', error: error.message });
  }
});

// Get All Orders (for admin/partner)
// SECURITY: CRITICAL - Protected - Only authenticated Admins/Partners can view all orders
app.get('/api/orders', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching orders:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
    }

    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
  }
});

// Get Orders by Customer ID
// SECURITY: CRITICAL - Protected - Users can only view their own orders
app.get('/api/orders/customer/:customerId', authenticateToken, requireOwnOrder, async (req, res) => {
  try {
    const { customerId } = req.params;

    const { data, error } = await supabase
      .from('orders')
      .select('*, restaurants:restaurant_id(owner_phone, name)')
      .eq('customer_id', customerId)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching customer orders:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
    }

    // Parse JSON fields and add a normalized display label.
    // NIVA Foods Room Delivery introduces two additional customer-visible statuses:
    //   - 'prepared'          ? "Order Prepared"
    //   - 'arrived_at_campus' ? "Arrived at Campus"
    // For room-delivery orders, 'out_for_delivery' displays as
    // "Delivery Partner Took Order" (the customer never sees the words
    // "Out for Delivery" for room delivery).
    const buildStatusDisplay = (order) => {
      const s = order.status;
      const isRoom = order.delivery_type === 'room';
      if (isRoom) {
        const map = {
          placed:            'Order Placed',
          pending:           'Order Placed',
          taken:             'Restaurant is Preparing',
          accepted:          'Restaurant is Preparing',
          preparing:         'Restaurant is Preparing',
          prepared:          'Order Prepared',
          arrived_at_campus: 'Arrived at Campus',
          ready_for_pickup:  'Arrived at Campus',
          picked_up:         'Out for Delivery',
          out_for_delivery:  'Out for Delivery',
          delivered:         'Delivered',
          cancelled:         'Cancelled',
          rejected:          'Cancelled',
        };
        return map[s] || s;
      }
      const map = {
        placed:           'Pending',
        pending:          'Pending',
        accepted:         'Accepted',
        preparing:        'Being Prepared',
        prepared:         'Order Prepared',
        ready_for_pickup: 'Ready for Pickup',
        taken:            'Accepted',
        picked_up:        'Out for Delivery',
        out_for_delivery: 'Out for Delivery',
        delivered:        'Delivered',
        cancelled:        'Cancelled',
      };
      return map[s] || s;
    };

    const parsedOrders = (data || []).map(order => {
      const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
      // Attach restaurant phone from the joined restaurant record
      const restaurantData = order.restaurants;
      const vendor_phone = restaurantData?.owner_phone || null;
      // Clean up the joined object from the response
      const { restaurants, ...orderWithoutJoin } = order;

      // -- Partner Phone Visibility --------------------------------------
      // The delivery partner's phone number is exposed to the customer as soon
      // as a partner is ASSIGNED to the order (partner_phone is only ever set
      // by the atomic accept/claim handler). The customer can then reach the
      // partner directly for tracking and coordination. No QR-handover gate.
      const safePartnerPhone = order.partner_phone || null;

      return {
        ...orderWithoutJoin,
        items,
        vendor_phone,
        partner_phone: safePartnerPhone,
        status_display: buildStatusDisplay(order)
      };
    });

    // ── Delivery OTP (Room & Block only) ──────────────────────────────────
    // Generate (idempotently) and attach the 4-digit Delivery OTP ONLY for the
    // owning customer and ONLY while the order is active. Partner/admin callers
    // of this shared endpoint NEVER receive the code. Normal Delivery and
    // delivered/cancelled orders carry no OTP (hidden after completion).
    try {
      if (req.userRole === 'customer') {
        const otpMap = await deliveryOtpService.ensureOtpsForOrders(supabase, parsedOrders);
        for (const o of parsedOrders) {
          const code = otpMap.get(o.id);
          if (code) o.delivery_otp = code;
        }
      }
    } catch (otpErr) {
      // Never let OTP enrichment break the orders listing.
      console.warn('[OTP] attach to customer orders failed (non-fatal):', otpErr.message);
    }

    res.json({ success: true, data: parsedOrders });
  } catch (error) {
    console.error('Error fetching customer orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
  }
});

// ── Delivery OTP (Room & Block) ───────────────────────────────────────────
// SECURITY: Only the authenticated customer who OWNS the order can retrieve the
// 4-digit Delivery OTP. The OTP is stored in a service-role-only table so it is
// never exposed to the partner, to public APIs, logs, or realtime payloads.
// The OTP is generated idempotently on first read and stays available across
// refreshes/re-logins while the order is active; it is hidden once delivered.
app.get('/api/orders/:orderId/delivery-otp', authenticateToken, async (req, res) => {
  try {
    const { orderId } = req.params;
    const userId = req.user.id;

    const { data: order, error } = await supabase
      .from('orders')
      .select('id, customer_id, status, delivery_type')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Strict ownership — the owning customer only (partners/admins are denied here).
    const isOwner = String(order.customer_id || '').toLowerCase() === String(userId).toLowerCase();
    if (!isOwner) {
      return res.status(403).json({ success: false, error: 'Forbidden', message: 'You can only view the OTP for your own order.' });
    }

    if (!deliveryOtpService.isOtpEligible(order)) {
      return res.status(400).json({ success: false, error: 'NOT_ELIGIBLE', message: 'This order type does not use a delivery OTP.' });
    }

    // Hidden once the order is no longer active (delivered / cancelled).
    if (!deliveryOtpService.isActiveStatus(order.status)) {
      return res.json({ success: true, delivery_otp: null, active: false });
    }

    const code = await deliveryOtpService.ensureDeliveryOtp(supabase, order);
    if (!code) {
      return res.status(500).json({ success: false, message: 'OTP unavailable. Please try again.' });
    }
    return res.json({ success: true, delivery_otp: code, active: true });
  } catch (e) {
    console.error('[OTP] GET /api/orders/:orderId/delivery-otp error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch delivery OTP' });
  }
});

// Admin-only recovery: rotate the Delivery OTP for an active Room/Block order
// (e.g. if a code becomes unusable). Clears any brute-force lock. Admins are
// trusted operators and may read the new code to relay it to the customer.
app.post('/api/admin/orders/:orderId/reset-delivery-otp', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { data: order, error } = await supabase
      .from('orders')
      .select('id, status, delivery_type')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    if (!deliveryOtpService.isOtpEligible(order)) {
      return res.status(400).json({ success: false, message: 'This order type does not use a delivery OTP.' });
    }
    if (!deliveryOtpService.isActiveStatus(order.status)) {
      return res.status(409).json({ success: false, message: 'Order is not active; OTP cannot be reset.' });
    }

    const code = await deliveryOtpService.regenerateDeliveryOtp(supabase, order);
    if (!code) {
      return res.status(500).json({ success: false, message: 'Failed to reset OTP' });
    }
    return res.json({ success: true, delivery_otp: code });
  } catch (e) {
    console.error('[OTP] POST /api/admin/orders/:orderId/reset-delivery-otp error:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to reset delivery OTP' });
  }
});

// Delete Order by ID
// SECURITY: Protected - Admins can delete any order, customers can delete their own orders
app.delete('/api/orders/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    // Role from app_metadata ONLY (user_metadata is user-writable → escalation).
    const userRole = req.user.app_metadata?.role;

    // SECURITY LOG: Track deletion attempts (no sensitive data)
    console.log('Order deletion attempt:', {
      orderId: id,
      userId: userId,
      userRole: userRole || 'no-role-set',
      timestamp: new Date().toISOString()
    });

    // First, fetch the order to check ownership
    const { data: orderData, error: fetchError } = await supabase
      .from('orders')
      .select('customer_id, status')
      .eq('id', id)
      .single();

    if (fetchError || !orderData) {
      console.log('Order deletion failed: Order not found', { orderId: id });
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // SECURITY LOG: Compare IDs for debugging
    console.log('Ownership check:', {
      orderCustomerId: orderData.customer_id,
      authenticatedUserId: userId,
      idsMatch: orderData.customer_id === userId,
      typeOrderCustomerId: typeof orderData.customer_id,
      typeUserId: typeof userId
    });

    // Authorization Logic:
    // 1. Admin can delete any order
    // 2. Customer can delete ONLY their own order (strict ownership check)
    // 3. Partner cannot delete customer orders
    // 4. Users without role can delete their own orders (treated as customers)
    
    const isAdmin = userRole === 'admin';
    const isPartner = userRole === 'partner';
    const ownsOrder = String(orderData.customer_id).toLowerCase() === String(userId).toLowerCase();

    // Partners are explicitly denied
    if (isPartner) {
      console.log('Order deletion denied: Partner attempted to delete customer order', {
        orderId: id,
        partnerId: userId
      });
      return res.status(403).json({ 
        success: false, 
        message: 'Partners cannot delete customer orders' 
      });
    }

    // If not admin, must own the order
    if (!isAdmin && !ownsOrder) {
      console.log('Order deletion denied: Ownership check failed', {
        orderId: id,
        orderOwner: orderData.customer_id,
        attemptedBy: userId
      });
      return res.status(403).json({ 
        success: false, 
        message: 'Unauthorized: You can only delete your own orders' 
      });
    }

    // Delete the order
    const { data, error } = await supabase
      .from('orders')
      .delete()
      .eq('id', id)
      .select();

    if (error) {
      console.error('Error deleting order:', error);
      return res.status(500).json({ success: false, message: 'Failed to delete order', error: error.message });
    }

    if (!data || data.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    console.log('Order deleted successfully:', {
      orderId: id,
      deletedBy: userId,
      deletedByRole: userRole || 'customer'
    });

    res.json({ success: true, message: 'Order deleted successfully', data: data[0] });
  } catch (error) {
    console.error('Error deleting order:', error);
    res.status(500).json({ success: false, message: 'Failed to delete order', error: error.message });
  }
});

// =======================
// COUPON ENDPOINTS
// =======================

// Get all products by category (for coupon management)
// Now database-driven to support admin-added products
app.get('/api/products/by-category/:category', async (req, res) => {
  try {
    const { category } = req.params;
    
    // Query database for products matching the category
    const { data: products, error } = await supabase
      .from('menu_items')
      .select('id, name, price, category, is_active, in_stock')
      .eq('category', category)
      .eq('is_active', true)
      .order('name');
    
    if (error) {
      console.error('Database error fetching products by category:', error);
      return res.status(500).json({ 
        success: false, 
        message: 'Failed to fetch products from database' 
      });
    }
    
    const formattedProducts = products.map(p => ({
      id: String(p.id),
      name: p.name,
      price: parseFloat(p.price),
      category: p.category,
      in_stock: p.in_stock
    }));
    
    return res.json({ success: true, products: formattedProducts });
  } catch (error) {
    console.error('Error fetching products by category:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch products' });
  }
});

// -- Shared helper: build coupon column payload from the admin request body --
// Only maps provided fields so PUT can do partial updates. All eligibility
// fields default safely at the DB level (migration 017).
function buildCouponPayload(body, { isCreate } = {}) {
  const payload = {};
  const set = (key, val) => { if (val !== undefined) payload[key] = val; };

  if (body.couponName !== undefined) set('coupon_name', body.couponName || null);
  if (body.description !== undefined) set('description', body.description || null);
  if (body.discountType !== undefined) set('discount_type', body.discountType || null);
  if (body.discountValue !== undefined) set('discount_value', parseFloat(body.discountValue) || 0);
  if (body.couponType !== undefined) set('coupon_type', body.couponType || 'pack');
  if (body.fixedComboPrice !== undefined) set('fixed_combo_price', body.fixedComboPrice != null ? parseFloat(body.fixedComboPrice) : null);
  if (body.applicableProducts !== undefined) set('applicable_products', Array.isArray(body.applicableProducts) ? body.applicableProducts.map(String) : []);

  if (body.freeRoomDelivery !== undefined) set('free_room_delivery', body.freeRoomDelivery === true);
  if (body.waiveGst !== undefined) set('waive_gst', body.waiveGst === true);
  if (body.restaurantScope !== undefined) set('restaurant_scope', body.restaurantScope === 'selected' ? 'selected' : 'all');
  if (body.applicableRestaurantIds !== undefined) set('applicable_restaurant_ids', Array.isArray(body.applicableRestaurantIds) ? body.applicableRestaurantIds : []);
  if (body.cuisineScope !== undefined) set('cuisine_scope', body.cuisineScope === 'selected' ? 'selected' : 'all');
  if (body.applicableCuisines !== undefined) set('applicable_cuisines', Array.isArray(body.applicableCuisines) ? body.applicableCuisines : []);

  // College eligibility (migration 040). 'all' (default) = every college;
  // 'selected' = only applicable_college_ids. Admin keeps ONE global coupon list.
  if (body.collegeScope !== undefined) set('college_scope', body.collegeScope === 'selected' ? 'selected' : 'all');
  if (body.applicableCollegeIds !== undefined) set('applicable_college_ids', Array.isArray(body.applicableCollegeIds) ? body.applicableCollegeIds : []);

  if (body.minOrderValue !== undefined) set('min_order_value', parseFloat(body.minOrderValue) || 0);
  if (body.maxOrderValue !== undefined) set('max_order_value', body.maxOrderValue !== '' && body.maxOrderValue != null ? parseFloat(body.maxOrderValue) : null);

  if (body.singleUsePerCustomer !== undefined) set('single_use_per_customer', body.singleUsePerCustomer === true);
  if (body.perCustomerLimit !== undefined) set('per_customer_limit', body.perCustomerLimit !== '' && body.perCustomerLimit != null ? parseInt(body.perCustomerLimit, 10) : null);
  if (body.maxUses !== undefined) set('max_uses', body.maxUses !== '' && body.maxUses != null ? parseInt(body.maxUses, 10) : null);

  if (body.startDate !== undefined) set('start_date', body.startDate || null);
  if (body.endDate !== undefined) set('end_date', body.endDate || null);
  if (typeof body.isActive === 'boolean') set('is_active', body.isActive);

  if (isCreate) {
    // Preserve legacy non-null-ish defaults used elsewhere.
    if (payload.coupon_type === undefined) payload.coupon_type = 'fastfood';
    if (payload.product_name === undefined) payload.product_name = 'All Fast Food Items';
    if (payload.product_type === undefined) payload.product_type = 'fastfood';
    if (payload.is_active === undefined) payload.is_active = true;
  }
  return payload;
}

// Get all coupons (Admin) � supports optional ?q= and ?status=active|inactive|expired|all
// SECURITY: Protected - Only authenticated Admins can view coupons
app.get('/api/admin/coupons', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { q, status } = req.query;
    let query = supabase.from('coupons').select('*').order('created_at', { ascending: false });
    if (q && String(q).trim()) {
      const safe = String(q).replace(/[,()%]/g, ' ').trim();
      query = query.or(`coupon_code.ilike.%${safe}%,coupon_name.ilike.%${safe}%`);
    }
    const { data, error } = await query;
    if (error) throw error;

    let coupons = data || [];
    const now = new Date();
    if (status && status !== 'all') {
      coupons = coupons.filter((c) => {
        const expired = c.end_date && new Date(c.end_date) < now;
        if (status === 'active') return c.is_active && !expired;
        if (status === 'inactive') return !c.is_active;
        if (status === 'expired') return !!expired;
        return true;
      });
    }
    res.json({ success: true, coupons });
  } catch (error) {
    console.error('Error fetching coupons:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch coupons' });
  }
});

// Coupon meta (Admin) � active restaurants + distinct cuisines/categories for
// the create/edit multi-selects. Fetched dynamically (never hardcoded).
app.get('/api/admin/coupons/meta', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const [restRes, menuRes, collegeRes] = await Promise.all([
      supabase.from('restaurants').select('id, name').eq('is_active', true).order('name', { ascending: true }),
      supabase.from('menu_items').select('category').eq('is_active', true),
      supabase.from('colleges').select('id, name').eq('is_active', true).order('name', { ascending: true }),
    ]);
    const cuisines = [...new Set((menuRes.data || [])
      .map((m) => (m.category || '').trim())
      .filter(Boolean))].sort((a, b) => a.localeCompare(b));
    res.json({ success: true, restaurants: restRes.data || [], cuisines, colleges: collegeRes.data || [] });
  } catch (error) {
    console.error('Error fetching coupon meta:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch coupon meta' });
  }
});

// Create coupon (Admin) � full field set incl. Free Room Delivery + eligibility
// SECURITY: Protected - Only authenticated Admins can create coupons
app.post('/api/admin/coupons', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { couponCode, discountType, discountValue, freeRoomDelivery, waiveGst } = req.body;

    if (!couponCode || !String(couponCode).trim()) {
      return res.status(400).json({ success: false, message: 'Coupon code is required' });
    }

    // A coupon must provide at least one benefit: free room delivery, GST waiver, or a discount.
    const hasDiscount = discountType && parseFloat(discountValue) > 0;
    if (!freeRoomDelivery && !waiveGst && !hasDiscount) {
      return res.status(400).json({ success: false, message: 'Enable Free Room Delivery, Waive GST, or set a discount value.' });
    }
    if (hasDiscount) {
      if (!['percentage', 'flat'].includes(discountType)) {
        return res.status(400).json({ success: false, message: 'discountType must be "percentage" or "flat"' });
      }
      if (discountType === 'percentage' && parseFloat(discountValue) > 100) {
        return res.status(400).json({ success: false, message: 'Percentage discount cannot exceed 100%' });
      }
    }

    const { data: existing } = await supabase
      .from('coupons')
      .select('coupon_code')
      .eq('coupon_code', couponCode.toUpperCase())
      .maybeSingle();
    if (existing) {
      return res.status(400).json({ success: false, message: 'Coupon code already exists' });
    }

    const insertData = buildCouponPayload(req.body, { isCreate: true });
    insertData.coupon_code = couponCode.toUpperCase();
    if (!hasDiscount) { insertData.discount_type = insertData.discount_type || 'flat'; insertData.discount_value = 0; }

    const { data, error } = await supabase.from('coupons').insert([insertData]).select().single();
    if (error) { console.error('Supabase insert error:', error); throw error; }

    res.json({ success: true, coupon: data, message: 'Coupon created successfully' });
  } catch (error) {
    console.error('Error creating coupon:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to create coupon' });
  }
});

// Update coupon (Admin) � supports full edit AND quick enable/disable toggle
// SECURITY: Protected - Only authenticated Admins can update coupons
app.put('/api/admin/coupons/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = buildCouponPayload(req.body, { isCreate: false });
    updateData.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from('coupons')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    res.json({ success: true, coupon: data, message: 'Coupon updated successfully' });
  } catch (error) {
    console.error('Error updating coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to update coupon' });
  }
});

// Coupon usage statistics + associated orders (Admin)
app.get('/api/admin/coupons/:id/usage', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { data: coupon } = await supabase.from('coupons').select('*').eq('id', id).maybeSingle();
    if (!coupon) return res.status(404).json({ success: false, message: 'Coupon not found' });

    let redemptions = [];
    try {
      const { data } = await supabase
        .from('coupon_redemptions')
        .select('*')
        .eq('coupon_id', id)
        .order('created_at', { ascending: false });
      redemptions = data || [];
    } catch { redemptions = []; }

    // Enrich with order info (order_number, customer, created_at) where available.
    const orderIds = [...new Set(redemptions.map((r) => r.order_id).filter(Boolean))];
    let orderMap = {};
    if (orderIds.length > 0) {
      const { data: orders } = await supabase
        .from('orders')
        .select('id, order_number, customer_name, customer_phone, total_amount, created_at, delivery_type')
        .in('id', orderIds);
      (orders || []).forEach((o) => { orderMap[o.id] = o; });
    }

    const uniqueCustomers = new Set(redemptions.map((r) => r.customer_id).filter(Boolean)).size;
    const usage = redemptions.map((r) => ({
      ...r,
      order: orderMap[r.order_id] || null,
    }));

    res.json({
      success: true,
      stats: {
        timesUsed: coupon.times_used || 0,
        redemptionCount: redemptions.length,
        uniqueCustomers,
        maxUses: coupon.max_uses || null,
        remainingUses: coupon.max_uses != null ? Math.max(0, coupon.max_uses - (coupon.times_used || 0)) : null,
      },
      redemptions: usage,
    });
  } catch (error) {
    console.error('Error fetching coupon usage:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch coupon usage' });
  }
});

// Delete coupon (Admin) � safe: if the coupon has been redeemed, it is disabled
// (not hard-deleted) so historical order records remain intact.
// SECURITY: Protected - Only authenticated Admins can delete coupons
app.delete('/api/admin/coupons/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;

    let redemptionCount = 0;
    try {
      const { count } = await supabase
        .from('coupon_redemptions')
        .select('id', { count: 'exact', head: true })
        .eq('coupon_id', id);
      redemptionCount = count || 0;
    } catch { redemptionCount = 0; }

    if (redemptionCount > 0) {
      await supabase.from('coupons').update({ is_active: false, updated_at: new Date().toISOString() }).eq('id', id);
      return res.json({
        success: true,
        softDeleted: true,
        message: 'This coupon has been used on past orders, so it was disabled instead of deleted to preserve order history.',
      });
    }

    const { error } = await supabase.from('coupons').delete().eq('id', id);
    if (error) throw error;
    res.json({ success: true, message: 'Coupon deleted successfully' });
  } catch (error) {
    console.error('Error deleting coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to delete coupon' });
  }
});

// Validate coupon (Customer - used during checkout)
// Validate and apply fastfood coupon
app.post('/api/coupon/validate', async (req, res) => {
  try {
    // deliveryType/hostelType/customerId are optional � when provided we can
    // preview the Free Room Delivery benefit exactly as it will be applied at
    // order creation. The backend remains the sole authority; this is a preview.
    const { couponCode, cartItems, deliveryType, hostelType, hostelName, customerId } = req.body;

    if (!couponCode || typeof couponCode !== 'string') {
      return res.status(400).json({ success: false, message: 'Coupon code is required' });
    }
    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return res.status(400).json({ success: false, message: 'Cart items are required' });
    }

    // -- Re-price the cart from the DB (never trust frontend prices) ----------
    const priced = await Promise.all(
      cartItems.map(async (item) => {
        const { data: product } = await supabase
          .from('menu_items')
          .select('id, name, price, category, restaurant_id, is_active, in_stock')
          .eq('id', item.id)
          .maybeSingle();
        const quantity = parseInt(item.quantity) || 1;
        const price = product ? parseFloat(product.price) : (parseFloat(item.price) || 0);
        return {
          id: item.id,
          name: product?.name || item.name,
          price,
          quantity,
          total: price * quantity,
          category: product?.category || null,
          restaurant_id: product?.restaurant_id || item.restaurant_id || null,
        };
      })
    );

    const serverCalculatedTotal = priced.reduce((sum, it) => sum + it.total, 0);
    const resolvedRestaurantId = priced.find((p) => p.restaurant_id)?.restaurant_id || null;

    // -- Preview room-delivery charge using the same server-authoritative rule --
    // Quantity-based (≤4 items → ₹19, >4 items → ₹29). Matches the
    // live create-order / foods-cod-initiate routes via lib/pricing.js.
    let previewRoomDeliveryCharge = 0;
    if (deliveryType === 'room') {
      previewRoomDeliveryCharge = pricing.getNivaFoodsRoomDeliveryCharge(pricing.calculatePacketCount(priced));
    }

    // Resolve the customer's college so the preview honours college-scoped
    // coupon eligibility (matches what create-order will enforce). Backend
    // remains the authority; a missing college just skips the preview gate.
    let previewCollegeId = null;
    if (customerId) {
      try {
        const { data: cust } = await supabase.from('customers').select('college_id').eq('id', customerId).maybeSingle();
        previewCollegeId = cust?.college_id || null;
      } catch { /* non-fatal */ }
    }

    const result = await applyCouponServerSide(supabase, {
      couponCode,
      verifiedItems: priced,
      serverCalculatedTotal,
      deliveryType: deliveryType || 'normal',
      roomDeliveryCharge: previewRoomDeliveryCharge,
      customerId: customerId || null,
      restaurantId: resolvedRestaurantId,
      collegeId: previewCollegeId,
    });

    if (result.error) {
      const status = result.error.code === 'INVALID_CODE' ? 404 : 400;
      return res.status(status).json({ success: false, message: result.error.message, error_code: result.error.code });
    }
    if (!result.applied) {
      return res.status(400).json({ success: false, message: 'This coupon does not apply to your order.' });
    }

    const discountAmount = result.discountAmount || 0;
    const roomDeliveryDiscount = result.roomDeliveryDiscount || 0;
    const finalTotal = Math.max(0, serverCalculatedTotal - discountAmount);

    const savings = [];
    if (discountAmount > 0) savings.push(`?${discountAmount} off food`);
    if (roomDeliveryDiscount > 0) savings.push('free room delivery');
    if (result.waiveGst) savings.push('GST waived');

    return res.json({
      success: true,
      message: savings.length ? `Coupon applied! ${savings.join(' + ')}.` : 'Coupon applied!',
      coupon: {
        code: result.appliedCoupon.code,
        name: result.appliedCoupon.name,
        benefitType: result.appliedCoupon.benefitType,
        discountType: result.appliedCoupon.discountType,
        discountValue: result.appliedCoupon.discountValue,
        freeRoomDelivery: result.freeRoomDelivery,
        waiveGst: result.waiveGst,
      },
      pricing: {
        eligibleTotal: serverCalculatedTotal,
        originalTotal: serverCalculatedTotal,
        discountAmount,
        finalTotal,
        roomDeliveryDiscount,
        originalRoomDeliveryCharge: previewRoomDeliveryCharge,
        finalRoomDeliveryCharge: result.finalRoomDeliveryCharge,
      },
    });
  } catch (error) {
    console.error('Error validating coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to validate coupon. Please try again.' });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'OK', message: 'Server is running' });
});

// Root route - minimal response, no route disclosure
app.get('/', (req, res) => {
  res.status(200).json({ status: 'OK' });
});

// --- Partner Management Router (new multi-partner system) -----------------
// Handles: profile, online-status, available-orders, my-orders, settlement, slot-control
// Also handles PUT /api/partner/orders/:orderId/status (owner-scoped transitions)
// --- Partner Slot Registration Router (mounted BEFORE /api/partner so the
//     more specific /api/partner/slots path is matched first) ---------------
app.use('/api/partner/slots', partnerSlotsRouter);

app.use('/api/partner', partnerManagementRouter);

// ─── Temporary JWT diagnostic (remove after confirming JWT is working) ─────────
// Protected by a header to prevent public access — not a permanent endpoint.
app.get('/api/jwt-check', (req, res) => {
  const diagKey = req.headers['x-diag-key'];
  if (diagKey !== 'niva-jwt-check-2026') {
    return res.status(403).json({ error: 'forbidden' });
  }
  const anonKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56bm9mY3B3amxpZG1sYmt2d3RnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjY0MjM3MDgsImV4cCI6MjA4MTk5OTcwOH0.TYJz5W_kOCnZGSxUVd_huI2t843LZrm69Skxbn40E-c';
  const secret = process.env.SUPABASE_JWT_SECRET || '';
  const jwtLib = require('jsonwebtoken');
  let verifyResult = 'FAIL';
  let verifyError = null;
  try {
    jwtLib.verify(anonKey, secret, { algorithms: ['HS256'] });
    verifyResult = 'PASS';
  } catch (e) {
    verifyError = e.message;
  }
  return res.json({
    secretPresent: !!secret,
    secretLength: secret.length,          // expected: 88
    secretFirstChars: secret.slice(0, 4), // expected: "zQZU" (safe to show)
    secretLastChars: secret.slice(-4),    // expected: "Q==" (safe to show)
    verifyResult,
    verifyError,
    onVercel: !!process.env.VERCEL,
  });
});
// ─────────────────────────────────────────────────────────────────────────────

// --- Legacy Partner Orders Router (restaurant-partner-portal state machine) -
// NOTE: This router is now shadowed by partnerManagementRouter for PUT /orders/:orderId/status
// because partnerManagementRouter is mounted first at /api/partner.
// Kept to avoid removing files � effectively unreachable for partner status transitions.
// The management router handles all partner order status updates with ownership checks.
app.use('/api/partner/orders', partnerOrdersRouter);

// --- Admin Partners Router -------------------------------------------------
app.use('/api/admin/partners', adminPartnersRouter);

// --- Restaurant Slot Router (mounted BEFORE /api/restaurant-portal) ---------
app.use('/api/restaurant-portal/slots', restaurantSlotsRouter);

// --- Restaurant Portal Router ----------------------------------------------
app.use('/api/restaurant-portal', restaurantPortalRouter);

// --- Mobile App Router (FCM token management + version check) --------------
app.use('/api/mobile', mobileRouter);

// --- Admin Restaurants Router ----------------------------------------------
app.use('/api/admin/restaurants', adminRestaurantsRouter);

// --- Admin Colleges + Restaurant Allocation Router -------------------------
app.use('/api/admin/colleges', adminCollegesRouter);

// --- Admin Analytics Router ------------------------------------------------
app.use('/api/admin/analytics', adminAnalyticsRouter);

// --- Delivery Availability Router ------------------------------------------
app.use('/api/delivery', deliveryAvailabilityRouter);

// --- Upload Router (Presigned URL + R2 Delete) -----------------------------
app.use('/api/upload', uploadRouter);

// --- NIVA Wallet Router (customer: balance, ledger, scratch rewards) --------
app.use('/api/wallet', walletRouter);

// --- Admin Wallet Router (overview, per-customer, ledger, reward config) ----
app.use('/api/admin/wallet', adminWalletRouter);

// --- NIVA Streak Routers (customer progress/rewards + admin campaigns) -------
app.use('/api/streak', streakRouter);
app.use('/api/admin/streaks', adminStreakRouter);

// --- Hero Banner Routers (public customer read + admin management) -----------
app.use('/api/hero-banners', heroBannerRouter);
app.use('/api/admin/hero-banners', adminHeroBannerRouter);

// --- Admin Notifications (broadcast push to colleges) -----------------------
app.use('/api/admin/notifications', adminNotificationsRouter);

// --- Admin Home Category Images (fixes previously-404 admin management) ------
app.use('/api/admin/category-images', adminCategoryImagesRouter);

// --- Admin Block Delivery + centralized Price Controller --------------------
app.use('/api/admin/block-delivery', adminBlockDeliveryRouter);
app.use('/api/admin/pricing', adminPricingRouter);

// --- Slot Delivery System routers -------------------------------------------
// Admin slot management, and the public customer slot-availability endpoint.
app.use('/api/admin/slots', adminSlotsRouter);
app.use('/api/slots', customerSlotsRouter);

// --- Public (customer) college list ----------------------------------------
// Lets the customer app present the list of colleges to choose from (college
// names are admin-configured in the DB, never hardcoded in the client). Only
// ACTIVE colleges are returned. READ-ONLY.
app.get('/api/colleges', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('colleges')
      .select('id, name, code')
      .eq('is_active', true)
      .order('name');
    if (error) throw error;
    return res.json({ success: true, colleges: data || [] });
  } catch (e) {
    console.error('[PUBLIC] GET /api/colleges:', e.message);
    return res.json({ success: true, colleges: [] });
  }
});

// --- Public (customer) home category list ----------------------------------
// Returns the admin-curated list of active food categories for the Home screen
// "What's on your mind?" row, with admin-managed images and ordering.
// collegeId is optional — when provided the item counts are restricted to
// restaurants allocated to that college.
app.get('/api/home/categories', async (req, res) => {
  try {
    const { collegeId } = req.query;

    // Active admin-configured categories (image_url, display_order set by admin)
    const { data: configs, error: cfgErr } = await supabase
      .from('home_category_images')
      .select('normalized_name, category_name, image_url, display_order')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (cfgErr) throw cfgErr;
    if (!configs || configs.length === 0) {
      return res.json({ success: true, categories: [] });
    }

    // Build the category name set we care about (only configured active ones)
    const normalizedSet = new Set(configs.map((c) => (c.normalized_name || '').toLowerCase()));

    // Count active menu items per category, optionally scoped to a college.
    let items = [];
    if (collegeId) {
      // Restaurants allocated to this college
      const { data: allocs, error: allocErr } = await supabase
        .from('college_restaurant_allocations')
        .select('restaurant_id')
        .eq('college_id', collegeId);
      if (allocErr) throw allocErr;
      const rIds = (allocs || []).map((a) => a.restaurant_id).filter(Boolean);
      if (rIds.length > 0) {
        const { data: mi, error: miErr } = await supabase
          .from('menu_items')
          .select('category')
          .eq('is_active', true)
          .in('restaurant_id', rIds)
          .not('category', 'is', null);
        if (miErr) throw miErr;
        items = mi || [];
      }
    } else {
      const { data: mi, error: miErr } = await supabase
        .from('menu_items')
        .select('category')
        .eq('is_active', true)
        .not('category', 'is', null)
        .limit(5000);
      if (miErr) throw miErr;
      items = mi || [];
    }

    // Count items per normalized category name
    const counts = new Map();
    for (const row of items) {
      const norm = String(row.category || '').trim().toLowerCase();
      if (norm && normalizedSet.has(norm)) {
        counts.set(norm, (counts.get(norm) || 0) + 1);
      }
    }

    const categories = configs
      .map((c) => ({
        name: c.category_name,
        item_count: counts.get(c.normalized_name) || 0,
        image_url: c.image_url || null,
        normalized_name: c.normalized_name,
      }));

    return res.json({ success: true, categories });
  } catch (e) {
    console.error('[PUBLIC] GET /api/home/categories:', e.message);
    // Return empty; the customer app falls back to Supabase direct query
    return res.json({ success: true, categories: [] });
  }
});

// --- Public (customer) read endpoints for Block Delivery + charge display ---
// The customer checkout reads these to render the block options and a live
// price breakdown. They are READ-ONLY and expose only display-safe fields; the
// final payable amount is always recomputed server-side at order creation.
app.get('/api/delivery/blocks', async (req, res) => {
  try {
    const collegeId = req.query.collegeId || pricingConfig.DEFAULT_COLLEGE_ID;
    const blocks = await pricingConfig.loadActiveBlocks(collegeId);
    return res.json({ success: true, blocks });
  } catch (e) {
    console.error('[PUBLIC] GET /api/delivery/blocks:', e.message);
    return res.json({ success: true, blocks: [] });
  }
});

app.get('/api/pricing/public-config', async (req, res) => {
  try {
    // Resolve the college EXACTLY the way order creation does (see
    // resolveOrderCollegeId), so the fee breakdown shown on the cart is always
    // priced from the SAME charge_config row the Razorpay order will use.
    // Without this, a cart whose customer college is unknown would display the
    // DEFAULT (SRM) college's fee while create-order prices the restaurant's
    // actual college — the exact "cart shows ₹5 but Razorpay charges ₹9" bug.
    // Priority:
    //   1. explicit collegeId (the customer's resolved college)
    //   2. the restaurant's own college (matches create-order's fallback when
    //      the customer's college is unknown)
    //   3. DEFAULT_COLLEGE_ID (single-campus / legacy)
    let collegeId = (req.query.collegeId && String(req.query.collegeId).trim()) || null;
    if (!collegeId) {
      const restaurantId = String(req.query.restaurantId || req.query.vendorId || '').trim();
      if (restaurantId) {
        collegeId = await pricingConfig.getCollegeIdForRestaurant(restaurantId);
      }
    }
    if (!collegeId) collegeId = pricingConfig.DEFAULT_COLLEGE_ID;
    const c = await pricingConfig.loadChargeConfig(collegeId);
    // Only display-relevant fields — never expose anything sensitive.
    return res.json({
      success: true,
      config: {
        prepaid_percent: c.prepaid_percent,
        platform_fee: c.platform_fee,
        platform_fee_enabled: c.platform_fee_enabled,
        cod_percent: c.cod_percent,
        cod_flat_amount: c.cod_flat_amount,
        cod_flat_threshold: c.cod_flat_threshold,
        gst_enabled: c.gst_enabled,
        gst_percent: c.gst_percent,
        gst_applies_to: c.gst_applies_to,
        handling_enabled: c.handling_enabled,
        handling_amount: c.handling_amount,
        // ── Delivery fees (migration 035) ────────────────────────────────
        normal_delivery_fee:        c.normal_delivery_fee,
        room_delivery_fee_standard: c.room_delivery_fee_standard,
        room_delivery_fee_premium:  c.room_delivery_fee_premium,
        cod_advance_enabled:        c.cod_advance_enabled,
        // ── Per-college Room Delivery flag (migration 040) ───────────────────
        // Included so the customer app can grey out the Room Delivery tab when
        // the admin has disabled it for this college.
        room_delivery_enabled:      c.room_delivery_enabled,
        // Reference amounts for FREE strikethrough display
        platform_fee_ref:        c.platform_fee_ref,
        cod_advance_ref:         c.cod_advance_ref,
        normal_delivery_fee_ref: c.normal_delivery_fee_ref,
        room_delivery_fee_ref:   c.room_delivery_fee_ref,
        // ── Debug field (not shown in UI, helps verify which config row was used) ──
        _config_version: c.version,
        _college_id: c.college_id,
      },
    });
  } catch (e) {
    console.error('[PUBLIC] GET /api/pricing/public-config:', e.message);
    return res.status(500).json({ success: false });
  }
});

// Handle 404 - Return JSON instead of HTML for API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({ 
    success: false, 
    error: 'API endpoint not found',
    path: req.originalUrl 
  });
});

// ─── Global error handler ────────────────────────────────────────────────────
// MUST be registered after all routes and the 404 handler (Express identifies
// error-handling middleware by its 4-parameter signature).
//
// Why this matters for CORS:
//   When cors() rejects an origin it calls next(err) instead of setting headers
//   and responding. Without a handler here, Express's built-in fallback sends a
//   plain-text 500 with NO Access-Control-Allow-Origin header — the browser then
//   reports both a CORS error and a 500, which looks like two separate problems.
//
// This handler:
//   1. Re-applies CORS Allow headers for the requesting origin (so the browser
//      can read the error body regardless of which allowed origin triggered it).
//   2. Returns 403 for CORS rejections instead of 500.
//   3. Returns structured JSON for all other unexpected errors.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const origin = req.headers.origin;

  // Re-apply CORS headers so the browser can always read the error body.
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }

  if (err && err.message === 'Not allowed by CORS') {
    console.warn('[CORS] Rejected origin:', origin || '(no origin header)');
    return res.status(403).json({
      success: false,
      error: 'Forbidden',
      message: 'Cross-origin request blocked',
    });
  }

  console.error('[GLOBAL ERROR]', req.method, req.originalUrl, err && err.message);
  return res.status((err && err.status) || 500).json({
    success: false,
    error: 'Internal Server Error',
    message: 'An unexpected error occurred',
  });
});

const server = app.listen(PORT, async () => {
  console.log(`Server is running on port ${PORT}`);
  // ── Startup diagnostic: check migration 035 ─────────────────────────────
  // Migration 035 adds cod_advance_enabled, delivery fee fields, and reference
  // amounts to charge_config. If this column is missing, COD advance cannot be
  // disabled per-college from the admin panel.
  try {
    const { data: colCheck, error: colErr } = await supabase
      .from('charge_config')
      .select('cod_advance_enabled')
      .limit(1);
    if (colErr && colErr.message && colErr.message.includes('cod_advance_enabled')) {
      console.warn('[STARTUP] ⚠️  Migration 035 NOT applied — cod_advance_enabled column missing.');
      console.warn('[STARTUP]    Run NIVA-Backend/migrations/035_campus_delivery_fees.sql in Supabase SQL Editor to fix COD advance per-college toggle.');
    } else {
      console.log('[STARTUP] ✅ Migration 035 applied — cod_advance_enabled column exists.');
    }
  } catch (e) {
    console.warn('[STARTUP] Could not verify migration 035:', e.message);
  }
});

// ─── Vercel serverless export ───────────────────────────────────────────
// Required for @vercel/node builder to route requests to Express
module.exports = app;
// Category Constants & Validation (for use in other modules)
// These can be imported by other backend modules for category validation
module.exports.VALID_CATEGORIES = VALID_CATEGORIES;
module.exports.validateCategory = validateCategory;

// ── Graceful shutdown (SIGTERM / SIGINT) ──────────────────────────────────────
// Azure Container Apps sends SIGTERM before stopping a container. This handler
// stops accepting new connections, drains in-flight requests, then exits cleanly.
// Without this, running requests would be abruptly killed on deployment updates.
function gracefulShutdown(signal) {
  console.log(`[shutdown] Received ${signal}. Closing HTTP server...`);
  server.close(() => {
    console.log('[shutdown] All connections drained. Exiting.');
    process.exit(0);
  });
  // Safety valve: force-quit after 10 s if connections do not drain.
  setTimeout(() => {
    console.error('[shutdown] Graceful shutdown timed out. Forcing exit.');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));