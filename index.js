const express = require('express');
const cors = require('cors');
const compression = require('compression');
const dotenv = require('dotenv');
const bodyParser = require('body-parser');
const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Security: Rate limiting for API protection
const rateLimit = {};
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const MAX_REQUESTS = 100; // Max requests per minute per IP

const rateLimitMiddleware = (req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress;
  const now = Date.now();
  
  if (!rateLimit[ip]) {
    rateLimit[ip] = { count: 1, startTime: now };
  } else {
    if (now - rateLimit[ip].startTime > RATE_LIMIT_WINDOW) {
      rateLimit[ip] = { count: 1, startTime: now };
    } else {
      rateLimit[ip].count++;
      if (rateLimit[ip].count > MAX_REQUESTS) {
        return res.status(429).json({ 
          success: false, 
          error: 'Too many requests. Please try again later.' 
        });
      }
    }
  }
  next();
};

// CORS Configuration for Production - Updated to support multiple ports
const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'https://niva-frontend.vercel.app',
  'https://niva2026.in',
  'https://www.niva2026.in'
];

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);
    
    // Check if origin is in allowed list or is a Vercel preview deployment
    if (allowedOrigins.includes(origin) || /\.vercel\.app$/.test(origin)) {
      callback(null, true);
    } else {
      console.warn('CORS blocked origin:', origin);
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

// ─── RAW BODY for Razorpay webhook signature verification ───────────────
// express.raw() MUST be registered BEFORE bodyParser.json() so the webhook
// route receives req.body as a Buffer (untouched bytes). body-parser then
// sees req._body === true and skips re-parsing.
app.use('/api/payment/webhook', express.raw({ type: 'application/json' }));

// JSON parsing for every OTHER route (webhook is excluded via _body flag)
app.use((req, res, next) => {
  // Double-guard: never JSON-parse the webhook route
  if (req.originalUrl === '/api/payment/webhook') return next();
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
app.use('/api/subscription-settings', (req, res, next) => {
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=60');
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

// Handle favicon.ico requests
app.get('/favicon.ico', (req, res) => res.status(204).end());

// Health check endpoint to verify database connection
app.get('/api/health', async (req, res) => {
  try {
    const { data, error } = await supabase.from('customers').select('count').limit(1);
    if (error) {
      return res.status(500).json({ 
        status: 'unhealthy', 
        database: 'disconnected',
        error: error.message,
        supabaseUrl: process.env.SUPABASE_URL ? 'configured' : 'MISSING',
        supabaseKey: process.env.SUPABASE_SERVICE_KEY ? 'configured' : 'MISSING'
      });
    }
    res.json({ 
      status: 'healthy', 
      database: 'connected',
      supabaseUrl: 'configured',
      supabaseKey: 'configured'
    });
  } catch (err) {
    res.status(500).json({ 
      status: 'error', 
      message: err.message,
      supabaseUrl: process.env.SUPABASE_URL ? 'configured' : 'MISSING',
      supabaseKey: process.env.SUPABASE_SERVICE_KEY ? 'configured' : 'MISSING'
    });
  }
});

// Supabase Client
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ========================================
// DEBUG: Order verification endpoint
// ========================================
// Use this to verify the orders table schema and recent orders.
// Call: GET /api/debug/orders-check
app.get('/api/debug/orders-check', async (req, res) => {
  try {
    console.log('🔍 [DEBUG] Orders check endpoint hit');

    // 1. Check recent orders
    const { data: recentOrders, error: ordersError } = await supabase
      .from('orders')
      .select('id, customer_name, total_amount, status, payment_id, razorpay_order_id, delivery_slot, delivery_date, coupon_code, created_at')
      .order('created_at', { ascending: false })
      .limit(10);

    // 2. Check recent pending orders
    const { data: pendingOrders, error: pendingError } = await supabase
      .from('pending_orders')
      .select('id, razorpay_order_id, customer_id, final_amount, status, delivery_slot, delivery_date, created_at')
      .order('created_at', { ascending: false })
      .limit(10);

    // 3. Try inserting and deleting a test record to verify schema
    let schemaTest = { success: false, message: '' };
    const testRecord = {
      customer_id: '00000000-0000-0000-0000-000000000000',
      customer_name: '__SCHEMA_TEST__',
      customer_email: 'test@test.com',
      customer_phone: '0000000000',
      items: '[]',
      total_amount: 0,
      status: 'placed',
      payment_id: '__test_' + Date.now(),
      payment_method: 'test',
      delivery_slot: null,
      delivery_date: null,
      razorpay_order_id: '__test_' + Date.now(),
      coupon_code: null,
      coupon_discount: 0,
      is_subscription: false,
      placed_at: new Date().toISOString(),
      delivery_dates: '[]'
    };

    const { data: testInsert, error: testInsertError } = await supabase
      .from('orders')
      .insert([testRecord])
      .select()
      .single();

    if (testInsertError) {
      schemaTest = { 
        success: false, 
        message: testInsertError.message,
        code: testInsertError.code,
        details: testInsertError.details,
        hint: testInsertError.hint,
        missingColumns: 'Check the error above — it likely mentions a missing column. Run fix_orders_table_migration.sql in Supabase SQL Editor.'
      };
    } else {
      // Clean up test record
      await supabase.from('orders').delete().eq('id', testInsert.id);
      schemaTest = { success: true, message: 'All required columns exist. Schema is correct.' };
    }

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      schemaTest,
      recentOrders: {
        count: (recentOrders || []).length,
        error: ordersError?.message || null,
        orders: recentOrders || []
      },
      pendingOrders: {
        count: (pendingOrders || []).length,
        error: pendingError?.message || null,
        orders: pendingOrders || []
      },
      config: {
        razorpayMode: razorpayKeyId?.startsWith('rzp_live_') ? 'LIVE' : 'TEST',
        razorpayKeyConfigured: !!razorpayKeyId,
        razorpaySecretConfigured: !!razorpayKeySecret,
        supabaseConfigured: !!process.env.SUPABASE_URL && !!process.env.SUPABASE_SERVICE_KEY
      }
    });
  } catch (error) {
    console.error('❌ [DEBUG] Orders check failed:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ========================================
// DEBUG: Verify a specific payment ID
// ========================================
app.get('/api/debug/payment-status/:paymentId', async (req, res) => {
  try {
    const { paymentId } = req.params;
    console.log(`🔍 [DEBUG] Checking payment status for: ${paymentId}`);

    // Check orders table
    const { data: order } = await supabase
      .from('orders')
      .select('id, status, payment_id, total_amount, created_at')
      .eq('payment_id', paymentId)
      .single();

    // Check pending_orders table
    const { data: pendingOrder } = await supabase
      .from('pending_orders')
      .select('id, razorpay_order_id, status, final_amount, created_at')
      .eq('payment_id', paymentId)
      .single();

    // Check Razorpay
    let razorpayPayment = null;
    try {
      razorpayPayment = await razorpay.payments.fetch(paymentId);
    } catch (e) {
      razorpayPayment = { error: e.message };
    }

    res.json({
      success: true,
      paymentId,
      orderInDB: order || null,
      pendingOrderInDB: pendingOrder || null,
      razorpayStatus: razorpayPayment ? {
        status: razorpayPayment.status,
        amount: razorpayPayment.amount,
        method: razorpayPayment.method,
        error: razorpayPayment.error
      } : null,
      diagnosis: !order && razorpayPayment?.status === 'captured'
        ? '⚠️ PAYMENT CAPTURED BUT NO ORDER IN DB — Order creation likely failed. Check server logs.'
        : order ? '✅ Order exists in database' : 'ℹ️ No order found'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ========================================
// DELIVERY SLOT CONFIGURATION & VALIDATION
// ========================================
const DELIVERY_SLOTS = {
  SLOT_12_2: '12:00 PM - 2:00 PM',
  SLOT_630_9: '6:30 PM - 9:00 PM'
};

const VALID_DELIVERY_SLOTS = [DELIVERY_SLOTS.SLOT_12_2, DELIVERY_SLOTS.SLOT_630_9];

/**
 * Validate delivery slot against cart items.
 *
 * BUSINESS RULE (fruit-based restriction):
 *   If the cart contains ANY fruit item AND the selected slot is 12–2 → reject.
 *   Fruit + FastFood mixed cart → still rejected for 12–2 (fruit presence is the gate).
 *   FastFood-only cart → both slots allowed.
 *
 * Returns { valid: true } or { valid: false, message: '...' }
 */
const validateDeliverySlot = (deliverySlot, cartItems) => {
  if (!deliverySlot || !VALID_DELIVERY_SLOTS.includes(deliverySlot)) {
    return { valid: false, message: 'Invalid delivery slot. Please select a valid slot.' };
  }

  if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
    return { valid: false, message: 'Cart is empty.' };
  }

  // Check if any item is a fruit
  const hasFruit = cartItems.some(item => {
    const itemType = (item.productType || item.type || '').toLowerCase();
    return itemType === 'fruit';
  });

  // If cart contains any fruit, the 12–2 slot is not permitted
  if (deliverySlot === DELIVERY_SLOTS.SLOT_12_2 && hasFruit) {
    return {
      valid: false,
      message: 'The 12:00 PM - 2:00 PM slot is not available for orders containing fruit items. Please select the 6:30 PM - 9:00 PM slot.'
    };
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

const PRODUCT_CATALOG = {
  fruits: [
    { id: 1, name: 'Apple', price: 69, type: 'fruit', image: '/fruits/apple.png' },
    { id: 2, name: 'Amla', price: 80, type: 'fruit', image: '/fruits/amla.png', outOfStock: true },
    { id: 3, name: 'Black Grapes', price: 39, type: 'fruit', image: '/fruits/blackgrapes.png' },
    { id: 4, name: 'Green Grapes', price: 69, type: 'fruit', image: '/fruits/greengrapes.png' },
    { id: 5, name: 'Guava', price: 39, type: 'fruit', image: '/fruits/guava.png' },
    { id: 6, name: 'Kiwi', price: 89, type: 'fruit', image: '/fruits/kiwi.png', outOfStock: true },
    { id: 7, name: 'Oranges', price: 49, type: 'fruit', image: '/fruits/oranges.png' },
    { id: 8, name: 'Papaya', price: 49, type: 'fruit', image: '/fruits/papaya.png' },
    { id: 9, name: 'Pineapple', price: 49, type: 'fruit', image: '/fruits/Pineapple.png' }
  ],
  packs: [
    { id: 1, name: 'Vit C Pack - Solo', price: 2399, type: 'pack', isSubscription: true, image: '/packs/vit-c_pack.png' },
    { id: 2, name: 'Vit C Pack - Duo', price: 3999, type: 'pack', isSubscription: true, image: '/packs/vit-c_pack-duo.png' },
    { id: 3, name: 'Standard Pack - Solo', price: 1999, type: 'pack', isSubscription: true, image: '/packs/standard_pack.png' },
    { id: 4, name: 'Standard Pack - Duo', price: 3599, type: 'pack', isSubscription: true, image: '/packs/standard_pack-duo.png' }
  ],
  bowls: [
    { id: 101, name: 'Vit C Bowl - Solo', price: 99, type: 'bowl', isSubscription: false, image: '/packs/vit-c_pack.png' },
    { id: 102, name: 'Vit C Bowl - Duo', price: 179, type: 'bowl', isSubscription: false, image: '/packs/vit-c_pack-duo.png' },
    { id: 103, name: 'Standard Bowl - Solo', price: 89, type: 'bowl', isSubscription: false, image: '/packs/standard_pack.png' },
    { id: 104, name: 'Standard Bowl - Duo', price: 159, type: 'bowl', isSubscription: false, image: '/packs/standard_pack-duo.png' }
  ],
  refreshments: [
    { id: 201, name: 'Coconut Juice', price: 129, type: 'refreshment', image: '/refreshments/coconut.png' },
    { id: 202, name: 'Lassi Luxe', price: 59, type: 'refreshment', image: '/refreshments/lassi-luxe.png' },
    { id: 203, name: 'Mohabbat Ka Sharbat', price: 79, type: 'refreshment', image: '/refreshments/mohabbat-ka-sharbat.png' },
    { id: 204, name: 'Zafrani Badam', price: 69, type: 'refreshment', image: '/refreshments/zafrani-badam.png' }
  ],
  fastfoods: [
    // Biryani
    { id: 301, name: 'Dum Biryani', price: 129, originalPrice: 200, type: 'fastfood', category: 'Biryani', image: '/BIryani/DumBiryani.png' },
    { id: 302, name: 'Fry Biryani', price: 139, originalPrice: 210, type: 'fastfood', category: 'Biryani', image: '/BIryani/FryBiryani.png', outOfStock: true },
    { id: 303, name: 'Biryani Combo', price: 149, originalPrice: 220, type: 'fastfood', category: 'Biryani', image: '/Combo/BiryaniCombo.png' },
    { id: 304, name: 'Chicken Fried Rice + Thums Up Combo', price: 129, originalPrice: 169, type: 'fastfood', category: 'Biryani', image: '/Combo/FriedRiceCombo.png' },
    // Fried Rice
    { id: 305, name: 'Chicken Fried Rice', price: 99, originalPrice: 120, type: 'fastfood', category: 'Fried Rice', image: '/FriedRice/ChickenFriedRice.png' },
    { id: 306, name: 'Egg Fried Rice', price: 89, originalPrice: 99, type: 'fastfood', category: 'Fried Rice', image: '/FriedRice/EggFriedRice.png' },
    { id: 307, name: 'Veg Fried Rice', price: 79, originalPrice: 89, type: 'fastfood', category: 'Fried Rice', image: '/FriedRice/VegFriedRice.png' },
    { id: 308, name: 'Veg Manchurian Fried Rice', price: 89, originalPrice: 99, type: 'fastfood', category: 'Fried Rice', image: '/FriedRice/VegManchurianRice.png' },
    // Noodles
    { id: 309, name: 'Chicken Noodles', price: 99, originalPrice: 120, type: 'fastfood', category: 'Noodles', image: '/Noodles/ChickenNoodles.png' },
    { id: 310, name: 'Egg Noodles', price: 89, originalPrice: 99, type: 'fastfood', category: 'Noodles', image: '/Noodles/EggNoodles.png' },
    { id: 311, name: 'Veg Manchurian Noodles', price: 89, originalPrice: 99, type: 'fastfood', category: 'Noodles', image: '/Noodles/VegManchurianNoodles.png' },
    { id: 312, name: 'Veg Noodles', price: 79, originalPrice: 89, type: 'fastfood', category: 'Noodles', image: '/Noodles/VegNoodles.png' },
    // Starters
    { id: 313, name: 'Chicken Manchurian', price: 179, originalPrice: 220, type: 'fastfood', category: 'Starters', image: '/Starters/ChickenManchurian.png' },
    { id: 314, name: 'Chilli Chicken', price: 179, originalPrice: 220, type: 'fastfood', category: 'Starters', image: '/Starters/ChilliChicken.png' },
    { id: 315, name: 'Veg Manchurian', price: 79, originalPrice: 99, type: 'fastfood', category: 'Starters', image: '/Starters/VegManchurian.png' },
    { id: 316, name: 'Chicken Haleem', price: 199, originalPrice: 299, type: 'fastfood', category: 'Specials', image: '/Haleem/Haleem.png' }
  ]
};

/**
 * Get product from catalog by ID and type
 * Returns null if product not found
 */
const getProductFromCatalog = (productId, productType) => {
  const id = parseInt(productId);
  
  if (productType === 'pack' || productType === 'subscription') {
    return PRODUCT_CATALOG.packs.find(p => p.id === id) || null;
  }
  if (productType === 'bowl') {
    return PRODUCT_CATALOG.bowls.find(p => p.id === id) || null;
  }
  if (productType === 'refreshment') {
    return PRODUCT_CATALOG.refreshments.find(p => p.id === id) || null;
  }
  if (productType === 'fastfood') {
    return PRODUCT_CATALOG.fastfoods.find(p => p.id === id) || null;
  }
  // Default to fruits
  return PRODUCT_CATALOG.fruits.find(p => p.id === id) || null;
};

/**
 * Get product from catalog by name (fallback)
 */
const getProductByName = (name) => {
  if (!name) return null;
  const searchName = name.toLowerCase().trim();
  
  const allProducts = [
    ...PRODUCT_CATALOG.fruits,
    ...PRODUCT_CATALOG.packs,
    ...PRODUCT_CATALOG.bowls,
    ...PRODUCT_CATALOG.refreshments,
    ...PRODUCT_CATALOG.fastfoods
  ];
  
  return allProducts.find(p => p.name.toLowerCase() === searchName) || null;
};

// ========================================
// SECURITY: AUTHENTICATION MIDDLEWARE
// ========================================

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

    // Verify token with Supabase
    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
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

      // Get user role from Supabase metadata
      const userRole = req.user.user_metadata?.role || req.user.app_metadata?.role;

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
    
    // Get user role from Supabase metadata (since requireRole may not have run)
    const userRole = req.userRole || req.user?.user_metadata?.role || req.user?.app_metadata?.role;
    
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

// Email Transporter
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

// Razorpay Instance - Auto-detect LOCALHOST for TEST MODE
const isLocalhost = !process.env.VERCEL && (process.env.NODE_ENV !== 'production');

// Test keys for localhost only - DO NOT USE IN PRODUCTION
const RAZORPAY_TEST_KEY = 'rzp_test_S01qKJJ0ovAUGa';
const RAZORPAY_TEST_SECRET = 'iDA9jzDEgxF6fQUDObTqxvLW';

// Use test keys on localhost, production keys on Vercel
const razorpayKeyId = isLocalhost ? RAZORPAY_TEST_KEY : process.env.RAZORPAY_KEY_ID;
const razorpayKeySecret = isLocalhost ? RAZORPAY_TEST_SECRET : process.env.RAZORPAY_KEY_SECRET;

console.log('Initializing Razorpay...');
console.log('Environment:', isLocalhost ? 'LOCALHOST (TEST MODE)' : 'PRODUCTION (LIVE MODE)');

if (!razorpayKeyId || !razorpayKeySecret) {
  console.error('CRITICAL: Razorpay credentials not configured!');
  if (!isLocalhost) {
    console.error('Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env file for production');
  }
  process.exit(1);
}

const razorpay = new Razorpay({
  key_id: razorpayKeyId,
  key_secret: razorpayKeySecret
});

const razorpayMode = razorpayKeyId.startsWith('rzp_live_') ? 'LIVE' : 'TEST';
console.log(`Razorpay initialized in ${razorpayMode} mode`);

// Common NIVA Footer for all emails - function to generate unique content per email
// This prevents Gmail from collapsing/trimming the footer as "quoted text"
const getNivaEmailFooter = () => {
  const uniqueId = Date.now() + '-' + Math.random().toString(36).substr(2, 9);
  return `
              <div style="margin-top: 30px; padding-top: 25px; border-top: 2px solid #E5E7EB;">
                <h3 style="margin: 0 0 15px 0; color: #16A34A; text-align: center;">Stay Connected with NIVA 💚</h3>
                
                <div style="background-color: #F0FDF4; padding: 15px; border-radius: 8px; margin-bottom: 15px; text-align: center;">
                  <p style="margin: 0 0 8px 0;">📢 Join our official WhatsApp Channel for updates &amp; offers:</p>
                  <a href="https://whatsapp.com/channel/0029VbCQhdxId7nKq0tZEf3v" style="color: #16A34A; font-weight: bold; text-decoration: underline;">https://whatsapp.com/channel/0029VbCQhdxId7nKq0tZEf3v</a>
                </div>
                
                <div style="background-color: #F3F4F6; padding: 15px; border-radius: 8px; margin-bottom: 15px; text-align: center;">
                  <p style="margin: 0 0 10px 0; font-weight: bold;">Thank you for ordering with us! 💚</p>
                  <p style="margin: 0 0 5px 0;">📞 The Delivery Partner for Fast Foods: <strong>9299950587</strong></p>
                  <p style="margin: 0 0 5px 0;">🍎 The Delivery Partner for Fruits &amp; Refreshments: <strong>8978311985</strong></p>
                  <p style="margin: 0 0 0 0;">💳 For any extra queries related to payment and order contact us: <strong>9392178949</strong></p>
                </div>
                
                <p style="text-align: center; color: #6B7280; margin: 15px 0 5px 0;">Thank you for choosing <strong>NIVA</strong></p>
                <p style="text-align: center; color: #6B7280; margin: 0; font-weight: bold;">Team NIVA</p>
              </div>
              <div style="display:none;font-size:0;line-height:0;max-height:0;overflow:hidden;opacity:0;">&#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; ${uniqueId}</div>`;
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
                <h3 style="margin-top: 0; color: #111;">📦 Order Details</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Order Date:</strong> ${new Date().toLocaleString('en-IN')}</p>
                <p><strong>Payment Method:</strong> ${orderData.payment_method || 'Online Payment'}</p>
                <p><strong>Delivery Address:</strong> ${orderData.customer_college || 'N/A'}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">🛒 Order Summary</h3>
                ${orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: ₹${item.price}</span>
                  </div>
                `).join('')}
                <p style="margin-top: 15px; font-size: 16px;"><strong>Total Amount Paid: ₹${orderData.total_amount}</strong></p>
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
                <h3 style="margin-top: 0; color: #111;">👤 Customer &amp; Order Info</h3>
                <p><strong>Customer Name:</strong> ${orderData.customer_name}</p>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone || 'N/A'}</p>
                <p><strong>Address:</strong> ${orderData.customer_college || 'N/A'}</p>
                <p><strong>Payment:</strong> ${orderData.payment_method || 'Online Payment'}</p>
                <p><strong>Total:</strong> ₹${orderData.total_amount}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">🛒 Items</h3>
                ${orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Qty: ${item.quantity} | Price: ₹${item.price} | Subtotal: ₹${item.price * item.quantity}</span>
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
      subject: `🚚 New Delivery Available - #${orderData.orderId} | NIVA`,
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
                <h3 style="margin-top: 0; color: #111;">📦 Order Summary</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Delivery Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Amount:</strong> ₹${orderData.total_amount}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">🛒 Items to Deliver</h3>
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
                <h3 style="margin-top: 0; color: #111;">🛒 Items Ordered</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: ₹${item.price}</span>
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
                <h3 style="margin-top: 0; color: #111;">📋 Order Info</h3>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone || 'N/A'}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">🛒 Items</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 10px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Qty: ${item.quantity} | Price: ₹${item.price}</span>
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
                <p><strong>Amount to Collect:</strong> ₹${orderData.total_amount}</p>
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
                <h3 style="margin-top: 0; color: #111;">� Your Order</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 8px 0; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: ₹${item.price}</span>
                  </div>
                `).join('') : ''}
                <p style="margin-top: 10px;"><strong>Total: ₹${orderData.total_amount}</strong></p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">�📍 Delivery Address</h3>
                <p>${orderData.customer_college || 'Your registered address'}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #111;">📞 Delivery Partner Contacts</h3>
                <p>📞 The Delivery Partner for Fast Foods: <strong>9299950587</strong></p>
                <p>🍎 The Delivery Partner for Fruits &amp; Refreshments: <strong>8978311985</strong></p>
                <p>💳 For any extra queries related to payment and order contact us: <strong>9392178949</strong></p>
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
                <h3 style="margin-top: 0; color: #111;">🛒 Your Order</h3>
                ${orderData.items ? orderData.items.map(item => `
                  <div style="padding: 8px 0; border-bottom: 1px solid #E5E7EB;">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: ₹${item.price}</span>
                  </div>
                `).join('') : ''}
                <p style="margin-top: 10px;"><strong>Total: ₹${orderData.total_amount}</strong></p>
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
                <p><strong>Total:</strong> ₹${orderData.total_amount}</p>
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
                <h3 style="margin-top: 0; color: #059669;">📦 Delivery Summary</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Amount Collected:</strong> ₹${orderData.total_amount}</p>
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
  },

  // =======================
  // SUBSCRIPTION EMAIL TEMPLATES
  // =======================
  
  subscriptionStarted: {
    customer: (orderData) => ({
      subject: '🎉 Subscription Started - Your Daily Deliveries Begin Soon!',
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #8B5CF6 0%, #6D28D9 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">🎉 Subscription Started!</h1>
              <p style="margin: 10px 0 0 0; font-size: 16px;">Your daily fruit deliveries begin soon</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              <p>Thank you for choosing our subscription pack! Your subscription has been successfully activated.</p>
              
              <div style="background-color: #F3E8FF; border-left: 4px solid #8B5CF6; padding: 20px; margin: 20px 0; border-radius: 5px;">
                <h3 style="margin-top: 0; color: #6D28D9;">📅 Your Subscription Details</h3>
                <p><strong>Pack:</strong> ${orderData.pack_name}</p>
                <p><strong>Start Date:</strong> ${orderData.start_date}</p>
                <p><strong>End Date:</strong> ${orderData.end_date}</p>
                <p><strong>Total Delivery Days:</strong> ${orderData.total_days} days</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #374151;">🚚 First Delivery</h3>
                <p style="font-size: 18px; color: #8B5CF6;"><strong>Day 1 delivery on: ${orderData.first_delivery_date}</strong></p>
                <p>Be ready to receive your fresh fruits!</p>
              </div>
              
              <div style="background-color: #FEF3C7; padding: 15px; border-radius: 8px; margin: 20px 0;">
                <p style="margin: 0;"><strong>📌 Note:</strong> Deliveries are scheduled every day except Sundays. You can track your subscription in the app.</p>
              </div>
              
              <p style="text-align: center; font-size: 18px;">Stay healthy! 🍎🍊🍌🍇🍓</p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `📦 New Subscription Order - ${orderData.pack_name} #${orderData.orderId}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #8B5CF6 0%, #6D28D9 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">📦 New Subscription Order</h1>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>A new subscription order has been placed.</p>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0;">Order Details</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Pack:</strong> ${orderData.pack_name}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Email:</strong> ${orderData.customer_email}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone}</p>
                <p><strong>Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Start Date:</strong> ${orderData.start_date}</p>
                <p><strong>End Date:</strong> ${orderData.end_date}</p>
                <p><strong>Total Days:</strong> ${orderData.total_days}</p>
                <p><strong>Amount:</strong> ₹${orderData.total_amount}</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    })
  },

  subscriptionOutForDelivery: {
    customer: (orderData) => ({
      subject: `🚚 Day ${orderData.day_number} - Your Subscription Order is Out for Delivery!`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #F59E0B 0%, #D97706 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">🚚 Out for Delivery!</h1>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              
              <div style="padding: 20px; border-radius: 8px; margin: 20px 0; text-align: center;">
                <h2 style="margin: 0; color: #D97706;">Day ${orderData.day_number}</h2>
                <p style="margin: 10px 0 0 0; font-size: 16px;">Your subscription order is out for delivery today!</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <p><strong>Pack:</strong> ${orderData.pack_name}</p>
                <p><strong>Date:</strong> ${orderData.delivery_date}</p>
                <p><strong>Remaining Days:</strong> ${orderData.remaining_days}</p>
              </div>
              
              <p>Please be available to receive your fresh fruits. 🍎🍊🍌</p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `🚚 Subscription Day ${orderData.day_number} Out for Delivery - ${orderData.customer_name}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #F59E0B 0%, #D97706 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">🚚 Subscription Out for Delivery</h1>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Day:</strong> ${orderData.day_number} of ${orderData.total_days}</p>
                <p><strong>Pack:</strong> ${orderData.pack_name}</p>
                <p><strong>Date:</strong> ${orderData.delivery_date}</p>
                <p><strong>Marked by:</strong> ${orderData.marked_by}</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    })
  },

  subscriptionDelivered: {
    customer: (orderData) => ({
      subject: `✅ Day ${orderData.day_number} Delivered - Have a Nice Day!`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #10B981 0%, #059669 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">✅ Delivered!</h1>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              
              <div style="padding: 20px; border-radius: 8px; margin: 20px 0; text-align: center;">
                <h2 style="margin: 0; color: #059669;">Day ${orderData.day_number} ✓</h2>
                <p style="margin: 10px 0 0 0; font-size: 16px;">Your subscription delivery has been completed!</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0;">📊 Subscription Progress</h3>
                <p><strong>Delivered:</strong> ${orderData.delivered_days} days</p>
                <p><strong>Remaining:</strong> ${orderData.remaining_days} days</p>
                <p><strong>Pack:</strong> ${orderData.pack_name}</p>
              </div>
              
              <p style="text-align: center; font-size: 20px;">Have a nice day! 🌟</p>
              <p style="text-align: center;">Enjoy your fresh fruits! 🍎🍊🍌🍇🍓</p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `✅ Subscription Day ${orderData.day_number} Delivered - ${orderData.customer_name}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #10B981 0%, #059669 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">✅ Subscription Delivered</h1>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Day:</strong> ${orderData.day_number} of ${orderData.total_days}</p>
                <p><strong>Delivered:</strong> ${orderData.delivered_days} days</p>
                <p><strong>Remaining:</strong> ${orderData.remaining_days} days</p>
                <p><strong>Pack:</strong> ${orderData.pack_name}</p>
                <p><strong>Date:</strong> ${orderData.delivery_date}</p>
                <p><strong>Marked by:</strong> ${orderData.marked_by}</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    })
  },

  // Next Day Delivery Reminder - sent to customers after today's delivery is completed
  nextDayReminder: {
    customer: (orderData) => ({
      subject: `📅 Tomorrow: Day ${orderData.next_day_number} Subscription Delivery`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #8B5CF6 0%, #6366F1 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">📅 Tomorrow's Delivery Reminder</h1>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              
              <div style="background-color: #D1FAE5; border: 2px solid #10B981; padding: 15px; border-radius: 8px; margin: 20px 0; text-align: center;">
                <p style="margin: 0; color: #059669; font-size: 16px;">✅ Today's Day ${orderData.today_day_number} delivery completed!</p>
              </div>
              
              <div style="padding: 20px; border-radius: 8px; margin: 20px 0; text-align: center;">
                <h2 style="margin: 0; color: #7C3AED;">Tomorrow: Day ${orderData.next_day_number}</h2>
                <p style="margin: 10px 0 0 0; font-size: 16px;">${orderData.next_delivery_date}</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0;">📦 Your Subscription Pack</h3>
                <p><strong>Pack:</strong> ${orderData.pack_name}</p>
                <p><strong>Progress:</strong> ${orderData.delivered_days} of ${orderData.total_days} days delivered</p>
                <p><strong>Remaining:</strong> ${orderData.remaining_days} days</p>
              </div>
              
              <p style="text-align: center;">Get ready for your fresh fruits tomorrow! 🍎🍊🍌</p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `📅 Tomorrow's Subscription Deliveries - Day ${orderData.next_day_number} (${orderData.total_customers} customers)`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #8B5CF6 0%, #6366F1 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">📅 Tomorrow's Delivery Summary</h1>
              <p style="margin: 10px 0 0 0;">Day ${orderData.next_day_number} • ${orderData.next_delivery_date}</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <div style="background-color: #EDE9FE; padding: 20px; border-radius: 8px; margin: 20px 0; text-align: center;">
                <h2 style="margin: 0; color: #7C3AED;">${orderData.total_customers}</h2>
                <p style="margin: 5px 0 0 0;">Subscription Deliveries Tomorrow</p>
              </div>
              
              <div style="background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                <h3 style="margin-top: 0;">📊 Today's Summary</h3>
                <p><strong>Day ${orderData.today_day_number} Completed:</strong> ${orderData.delivered_today} deliveries</p>
                <p><strong>All Customers Notified:</strong> ✅ Yes</p>
              </div>
              
              <h3>📋 Tomorrow's Customers:</h3>
              <div style="background-color: #ffffff; border: 1px solid #E5E7EB; border-radius: 8px; margin: 20px 0;">
                ${orderData.customer_list.map(c => `
                  <div style="padding: 12px 15px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${c.name}</strong><br>
                    <span style="color: #6B7280; font-size: 14px;">${c.college} • ${c.phone}</span>
                  </div>
                `).join('')}
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `📅 Tomorrow's Subscription Deliveries - Day ${orderData.next_day_number} (${orderData.total_customers} customers)`,
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
        <body>
          <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #8B5CF6 0%, #6366F1 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
              <h1 style="margin: 0;">📅 Tomorrow's Delivery Schedule</h1>
              <p style="margin: 10px 0 0 0;">Day ${orderData.next_day_number} • ${orderData.next_delivery_date}</p>
            </div>
            <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
              <p>Hello Partner,</p>
              
              <div style="background-color: #EDE9FE; padding: 20px; border-radius: 8px; margin: 20px 0; text-align: center;">
                <h2 style="margin: 0; color: #7C3AED;">${orderData.total_customers}</h2>
                <p style="margin: 5px 0 0 0;">Subscription Deliveries Tomorrow</p>
              </div>
              
              <h3>📋 Customers to Deliver:</h3>
              <div style="background-color: #ffffff; border: 1px solid #E5E7EB; border-radius: 8px; margin: 20px 0;">
                ${orderData.customer_list.map(c => `
                  <div style="padding: 12px 15px; border-bottom: 1px solid #E5E7EB;">
                    <strong>${c.name}</strong><br>
                    <span style="color: #6B7280; font-size: 14px;">${c.college}</span><br>
                    <span style="color: #3B82F6;">📞 ${c.phone}</span>
                  </div>
                `).join('')}
              </div>
              
              <p style="text-align: center; margin-top: 20px;">Please prepare for tomorrow's deliveries! 🚚</p>
            </div>
          </div>
        </body>
        </html>
      `
    })
  }
};

// Helper function to send subscription emails (only to customer and admin, not partner)
async function sendSubscriptionEmail(templateType, orderData) {
  const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  const templates = emailTemplates[templateType];
  
  if (!templates) {
    console.error(`Email template '${templateType}' not found`);
    return;
  }
  
  try {
    // Send to customer
    if (orderData.customer_email) {
      const customerEmail = templates.customer(orderData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: orderData.customer_email,
        subject: customerEmail.subject,
        html: customerEmail.html
      });
      console.log(`✅ Subscription customer email sent for ${templateType}`);
    }
    
    // Send to admin
    if (templates.admin) {
      const adminEmailTemplate = templates.admin(orderData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: adminEmail,
        subject: adminEmailTemplate.subject,
        html: adminEmailTemplate.html
      });
      console.log(`✅ Subscription admin email sent for ${templateType}`);
    }
  } catch (error) {
    console.error(`❌ Error sending subscription emails for ${templateType}:`, error.message);
  }
}

// Helper function to send emails to all stakeholders
async function sendEmailsToAll(templateType, orderData) {
  const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  const partnerEmail = process.env.PARTNER_EMAIL;
  
  const templates = emailTemplates[templateType];
  
  try {
    // Send to customer
    if (orderData.customer_email) {
      const customerEmail = templates.customer(orderData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: orderData.customer_email,
        subject: customerEmail.subject,
        html: customerEmail.html
      });
      console.log(`✅ Customer email sent for ${templateType}`);
    }
    
    // Send to admin
    const adminEmailTemplate = templates.admin(orderData);
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: adminEmail,
      subject: adminEmailTemplate.subject,
      html: adminEmailTemplate.html
    });
    console.log(`✅ Admin email sent for ${templateType}`);
    
    // Send to partner
    if (partnerEmail) {
      const partnerEmailTemplate = templates.partner(orderData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: partnerEmail,
        subject: partnerEmailTemplate.subject,
        html: partnerEmailTemplate.html
      });
      console.log(`✅ Partner email sent for ${templateType}`);
    }
  } catch (error) {
    console.error(`❌ Error sending emails for ${templateType}:`, error.message);
  }
}

// Routes

// Create or update customer record (bypasses RLS using service key)
app.post('/api/customers/upsert', async (req, res) => {
  try {
    const { id, name, email, phone, college } = req.body;
    
    console.log('Customer upsert request:', { id, email, name, phone: phone ? 'provided' : 'empty' });
    
    if (!id || !email) {
      return res.status(400).json({ success: false, message: 'Missing required fields: id and email' });
    }
    
    // Check if supabase is initialized
    if (!supabase) {
      console.error('Supabase client not initialized');
      return res.status(500).json({ success: false, message: 'Database connection not available' });
    }
    
    // First check if a record exists with this ID or email
    const { data: existing, error: fetchError } = await supabase
      .from('customers')
      .select('*')
      .or(`id.eq.${id},email.eq.${email}`)
      .maybeSingle();
    
    if (fetchError) {
      console.error('Error fetching existing customer:', fetchError);
      return res.status(500).json({ success: false, message: 'Database query failed: ' + fetchError.message });
    }
    
    let data, error;
    
    if (existing) {
      // Update existing record - preserve phone and college if not provided or empty
      const updateData = {
        name: name || existing.name || email.split('@')[0],
        email
      };
      
      // Only update phone if a non-empty value is provided
      if (phone && phone.trim() !== '') {
        updateData.phone = phone;
      }
      
      // Only update college if a non-empty value is provided
      if (college && college.trim() !== '') {
        updateData.college = college;
      }
      
      const updateResult = await supabase
        .from('customers')
        .update(updateData)
        .eq('id', existing.id)
        .select()
        .single();
      
      data = updateResult.data;
      error = updateResult.error;
    } else {
      // Insert new record
      const insertResult = await supabase
        .from('customers')
        .insert([
          { 
            id,
            name: name || email.split('@')[0],
            email,
            phone: phone || '',
            college: college || ''
          }
        ])
        .select()
        .single();
      
      data = insertResult.data;
      error = insertResult.error;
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
app.put('/api/customers/update/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, college } = req.body;
    
    if (!id) {
      return res.status(400).json({ success: false, message: 'Missing customer ID' });
    }
    
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (phone !== undefined) updateData.phone = phone;
    if (college !== undefined) updateData.college = college;
    
    const { data, error } = await supabase
      .from('customers')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();
    
    if (error) {
      console.error('Error updating customer:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    
    if (!data) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in customer update:', error);
    res.status(500).json({ success: false, message: 'Failed to update customer record' });
  }
});

// Get customer by ID (bypasses RLS using service key)
app.get('/api/customers/:id', async (req, res) => {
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
            <p style="color: #666; font-size: 14px; margin-top: 20px;">⏱️ This OTP is valid for <strong>5 minutes</strong> only.</p>
            <p style="color: #666; font-size: 14px;">🔒 If you didn't request this OTP, please ignore this email.</p>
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

// Partner Login (Database check with bcrypt)
app.post('/api/partner/login', async (req, res) => {
  try {
    const { phone, password } = req.body;
    
    if (!phone || !password) {
      return res.status(400).json({ success: false, message: 'Phone and password required' });
    }
    
    const { data: partner, error } = await supabase
      .from('partners')
      .select('*')
      .eq('phone', phone)
      .maybeSingle();
    
    if (error) {
      console.error('Error checking partner credentials:', error);
      return res.status(500).json({ success: false, message: 'Login failed' });
    }
    
    if (!partner) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    // Check if partner is active
    if (partner.active === false) {
      return res.status(401).json({ success: false, message: 'Account is deactivated. Contact admin.' });
    }

    // Compare password - support both bcrypt hashed and plain text (legacy)
    let passwordMatch = false;
    if (partner.password.startsWith('$2')) {
      // bcrypt hashed password
      passwordMatch = await bcrypt.compare(password, partner.password);
    } else {
      // Plain text password (legacy support)
      passwordMatch = (partner.password === password);
    }

    if (passwordMatch) {
      // Don't expose password in response
      const { password: _, ...partnerData } = partner;
      res.json({ success: true, message: 'Login successful', role: 'partner', partner: partnerData });
    } else {
      res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
  } catch (error) {
    console.error('Error in partner login:', error);
    res.status(500).json({ success: false, message: 'Login failed' });
  }
});

// Get all partners (Admin)
// SECURITY: Protected - Only authenticated Admins can view partners
app.get('/api/admin/partners', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('partners')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, partners: data });
  } catch (error) {
    console.error('Error fetching partners:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch partners' });
  }
});

// Create partner (Admin)
// SECURITY: Protected - Only authenticated Admins can create partners
// Creates both Supabase Auth user and partners table entry
app.post('/api/admin/partners', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { name, phone, password } = req.body;
    
    if (!name || !phone || !password) {
      return res.status(400).json({ success: false, message: 'Name, phone and password required' });
    }
    
    // Check if phone already exists
    const { data: existing } = await supabase
      .from('partners')
      .select('phone')
      .eq('phone', phone)
      .maybeSingle();
    
    if (existing) {
      return res.status(400).json({ success: false, message: 'Partner with this phone already exists' });
    }

    // Create Supabase Auth user — Supabase handles password hashing internally
    const partnerEmail = `${phone}@partner.com`;
    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email: partnerEmail,
      password: password, // Plain text — Supabase hashes internally
      email_confirm: true,
      user_metadata: { name, phone, role: 'partner' },
      app_metadata: { role: 'partner' }
    });

    if (authError) {
      console.error('Error creating Supabase Auth user for partner:', authError);
      return res.status(500).json({ success: false, message: 'Failed to create partner auth account' });
    }

    // Insert into partners table (try with supabase_id, fallback without)
    const insertData = { 
      name, 
      phone, 
      password: password, // Plain text for legacy backend route
      hide_prices: false,
      lunch_slot_active: true,
      evening_slot_active: true,
      active: true,
      role: 'partner'
    };

    let data, error;
    ({ data, error } = await supabase
      .from('partners')
      .insert([{ ...insertData, supabase_id: authData.user.id }])
      .select()
      .single());

    if (error && error.message && error.message.includes('supabase_id')) {
      // Column doesn't exist yet — insert without it
      ({ data, error } = await supabase
        .from('partners')
        .insert([insertData])
        .select()
        .single());
    }
    
    if (error) throw error;
    
    // Don't expose password in response
    const { password: _, ...partnerData } = data;
    res.json({ success: true, partner: partnerData });
  } catch (error) {
    console.error('Error creating partner:', error);
    res.status(500).json({ success: false, message: 'Failed to create partner' });
  }
});

// Update partner (Admin)
// SECURITY: Protected - Only authenticated Admins can update partners
app.put('/api/admin/partners/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, password } = req.body;
    
    const updateData = {};
    if (name) updateData.name = name;
    if (phone) updateData.phone = phone;
    if (password) updateData.password = password;
    
    const { data, error } = await supabase
      .from('partners')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, partner: data });
  } catch (error) {
    console.error('Error updating partner:', error);
    res.status(500).json({ success: false, message: 'Failed to update partner' });
  }
});

// Delete partner (Admin)
// SECURITY: Protected - Only authenticated Admins can delete partners
app.delete('/api/admin/partners/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('partners')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Partner deleted successfully' });
  } catch (error) {
    console.error('Error deleting partner:', error);
    res.status(500).json({ success: false, message: 'Failed to delete partner' });
  }
});

// ========================================
// PARTNER PROFILE & SLOT CONTROL APIs
// ========================================

// Get partner profile by phone (for partner dashboard)
app.get('/api/partner/profile', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const userPhone = req.user.user_metadata?.phone || req.query.phone;
    
    if (!userPhone) {
      return res.status(400).json({ success: false, message: 'Phone number required' });
    }

    const { data: partner, error } = await supabase
      .from('partners')
      .select('id, name, phone, hide_prices, lunch_slot_active, evening_slot_active, active, role, created_at')
      .eq('phone', userPhone)
      .maybeSingle();

    if (error) throw error;

    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    res.json({ success: true, partner });
  } catch (error) {
    console.error('Error fetching partner profile:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch partner profile' });
  }
});

// Update partner slot control (Partner toggles slots on/off)
app.put('/api/partner/slot-control', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const userPhone = req.user.user_metadata?.phone || req.body.phone;
    const { lunchSlotActive, eveningSlotActive } = req.body;
    
    if (!userPhone) {
      return res.status(400).json({ success: false, message: 'Phone number required' });
    }

    const updateData = {};
    if (typeof lunchSlotActive === 'boolean') updateData.lunch_slot_active = lunchSlotActive;
    if (typeof eveningSlotActive === 'boolean') updateData.evening_slot_active = eveningSlotActive;

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, message: 'No slot control data provided' });
    }

    const { data, error } = await supabase
      .from('partners')
      .update(updateData)
      .eq('phone', userPhone)
      .select('id, name, phone, lunch_slot_active, evening_slot_active')
      .single();

    if (error) throw error;

    console.log(`✅ Slot control updated for ${userPhone}:`, updateData);
    res.json({ success: true, partner: data, message: 'Slot availability updated successfully' });
  } catch (error) {
    console.error('Error updating slot control:', error);
    res.status(500).json({ success: false, message: 'Failed to update slot control' });
  }
});

// Get slot availability (Public - for customer checkout)
app.get('/api/slot-availability', async (req, res) => {
  try {
    // Get all active partners and their slot controls
    const { data: partners, error } = await supabase
      .from('partners')
      .select('lunch_slot_active, evening_slot_active')
      .eq('active', true);

    if (error) throw error;

    // A slot is available if ANY active partner has it enabled
    // If no partners exist or no active partners, default to both slots active
    let lunchSlotActive = true;
    let eveningSlotActive = true;

    if (partners && partners.length > 0) {
      // If ANY partner has the slot disabled, disable it for customers
      // (Business rule: partner controls slot availability)
      lunchSlotActive = partners.some(p => p.lunch_slot_active !== false);
      eveningSlotActive = partners.some(p => p.evening_slot_active !== false);
    }

    res.json({
      success: true,
      slots: {
        lunchSlotActive,
        eveningSlotActive
      }
    });
  } catch (error) {
    console.error('Error fetching slot availability:', error);
    res.json({
      success: true,
      slots: { lunchSlotActive: true, eveningSlotActive: true }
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
    
    const totalRevenue = orders.reduce((sum, order) => sum + (order.amount || 0), 0);
    const activeSubscriptions = orders.filter(o => o.status === 'active').length;
    
    res.json({
      success: true,
      stats: {
        totalOrders: orders.length,
        totalCustomers: customers.length,
        totalRevenue,
        activeSubscriptions
      }
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

// =======================
// PACKS ENDPOINTS (Admin)
// =======================

// Get all packs
// SECURITY: Protected - Only authenticated Admins can manage packs
app.get('/api/admin/packs', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('packs')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, packs: data });
  } catch (error) {
    console.error('Error fetching packs:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch packs' });
  }
});

// Create pack
// SECURITY: Protected - Only authenticated Admins can create packs
app.post('/api/admin/packs', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { packName, packDescription, usesOfPack, numberOfDays, category, cost, items } = req.body;
    
    if (!packName || !packDescription || !usesOfPack || !numberOfDays || !category || !cost || !items) {
      return res.status(400).json({ success: false, message: 'All fields are required' });
    }
    
    const { data, error } = await supabase
      .from('packs')
      .insert([{
        pack_name: packName,
        pack_description: packDescription,
        uses_of_pack: usesOfPack,
        number_of_days: parseInt(numberOfDays),
        category: category,
        cost: parseFloat(cost),
        items: items
      }])
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, pack: data, message: 'Pack created successfully' });
  } catch (error) {
    console.error('Error creating pack:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to create pack' });
  }
});

// Delete pack
// SECURITY: Protected - Only authenticated Admins can delete packs
app.delete('/api/admin/packs/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('packs')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Pack deleted successfully' });
  } catch (error) {
    console.error('Error deleting pack:', error);
    res.status(500).json({ success: false, message: 'Failed to delete pack' });
  }
});

// =======================
// FRUITS ENDPOINTS (Admin)
// =======================

// Get all fruits
// SECURITY: Protected - Only authenticated Admins can manage fruits
app.get('/api/admin/fruits', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('fruits')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, fruits: data });
  } catch (error) {
    console.error('Error fetching fruits:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch fruits' });
  }
});

// Create fruit (with image upload)
// SECURITY: Protected - Only authenticated Admins can create fruits
app.post('/api/admin/fruits', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { name, description, category, price, image } = req.body;
    
    if (!name || !description || !category || !price) {
      return res.status(400).json({ success: false, message: 'Name, description, category and price are required' });
    }
    
    const { data, error } = await supabase
      .from('fruits')
      .insert([{
        name: name,
        description: description,
        category: category,
        price: parseFloat(price),
        image_url: image || null
      }])
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, fruit: data, message: 'Fruit added successfully' });
  } catch (error) {
    console.error('Error creating fruit:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to add fruit' });
  }
});

// Delete fruit
// SECURITY: Protected - Only authenticated Admins can delete fruits
app.delete('/api/admin/fruits/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('fruits')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Fruit deleted successfully' });
  } catch (error) {
    console.error('Error deleting fruit:', error);
    res.status(500).json({ success: false, message: 'Failed to delete fruit' });
  }
});

// =======================
// CUSTOMER ENDPOINTS
// =======================

// Get packs for customers
app.get('/api/customer/packs', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('packs')
      .select('*')
      .order('cost', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, packs: data });
  } catch (error) {
    console.error('Error fetching packs:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch packs' });
  }
});

// Get fruits for customers
app.get('/api/customer/fruits', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('fruits')
      .select('*')
      .order('name', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, fruits: data });
  } catch (error) {
    console.error('Error fetching fruits:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch fruits' });
  }
});

// Get fruits (public endpoint for search)
app.get('/api/fruits', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('fruits')
      .select('*')
      .order('name', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching fruits:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch fruits' });
  }
});

// Get packs (public endpoint for search)
app.get('/api/packs', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('packs')
      .select('*')
      .order('cost', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching packs:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch packs' });
  }
});

// Create order (Customer)
// SECURITY: Protected - Only authenticated users can create orders
app.post('/api/customer/order', authenticateToken, async (req, res) => {
  try {
    const { customerId, subscriptionDays, amount } = req.body;
    
    const { data, error } = await supabase
      .from('orders')
      .insert([
        {
          customer_id: customerId,
          subscription_days: subscriptionDays,
          amount: amount,
          status: 'pending',
          start_date: new Date().toISOString()
        }
      ])
      .select()
      .single();
    
    if (error) throw error;
    
    // Get customer email
    const { data: customer } = await supabase
      .from('customers')
      .select('email, name')
      .eq('id', customerId)
      .single();
    
    // Send confirmation email
    if (customer && customer.email) {
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: customer.email,
        subject: 'Order Confirmation - Fruit Bowl Delivery',
        html: `
          <h2>Order Confirmed!</h2>
          <p>Hi ${customer.name},</p>
          <p>Your fruit bowl subscription order has been placed successfully.</p>
          <p><strong>Order Details:</strong></p>
          <ul>
            <li>Order ID: ${data.id}</li>
            <li>Subscription: ${subscriptionDays} days</li>
            <li>Amount: ₹${amount}</li>
          </ul>
          <p>You will receive fresh fruit bowls daily (except Sundays).</p>
          <p>Thank you for choosing our service!</p>
        `
      });
    }
    
    res.json({ success: true, order: data, message: 'Order placed successfully' });
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({ success: false, message: 'Failed to create order' });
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

// Get partner orders (NEW)
// SECURITY: Protected - Only authenticated Partners/Admins can view orders
app.get('/api/partner/orders', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .order('order_date', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, orders: data });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// Partner takes an order
// SECURITY: Protected - Only authenticated Partners/Admins can take orders
app.put('/api/partner/order/:id/take', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { partnerId, partnerName, partnerPhone } = req.body;
    
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', id)
      .single();
    
    if (fetchError) throw fetchError;
    
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('orders')
      .update({
        status: 'taken',
        partner_id: partnerId,
        partner_name: partnerName,
        partner_phone: partnerPhone,
        taken_at: now,
        updated_at: now
      })
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    // Send emails to customer, admin, and partner using new template system
    try {
      const orderData = {
        orderId: id.slice(0, 8).toUpperCase(),
        customer_name: order.customer_name,
        customer_email: order.customer_email,
        customer_phone: order.customer_phone,
        customer_college: order.customer_college,
        total_amount: order.total_amount,
        partner_phone: partnerPhone,
        items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items
      };
      
      await sendEmailsToAll('orderTaken', orderData);
      
    } catch (emailError) {
      console.error('Failed to send emails for order taken:', emailError.message);
    }
    
    res.json({ success: true, message: 'Order taken successfully', order: data });
  } catch (error) {
    console.error('Error taking order:', error);
    res.status(500).json({ success: false, message: 'Failed to take order', error: error.message });
  }
});

// Partner marks order as out for delivery
// SECURITY: CRITICAL - Protected - Only authenticated Partners/Admins can mark orders out for delivery
app.put('/api/partner/order/:id/out-for-delivery', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', id)
      .single();
    
    if (fetchError) throw fetchError;
    
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('orders')
      .update({
        status: 'out_for_delivery',
        out_for_delivery_at: now,
        updated_at: now
      })
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    // Send emails to customer, admin, and partner using new template system
    try {
      const orderData = {
        orderId: id.slice(0, 8).toUpperCase(),
        customer_name: order.customer_name,
        customer_email: order.customer_email,
        customer_phone: order.customer_phone,
        customer_college: order.customer_college,
        total_amount: order.total_amount,
        partner_phone: order.partner_phone,
        items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items
      };
      
      await sendEmailsToAll('orderOutForDelivery', orderData);
      } catch (emailError) {
        console.error('Failed to send emails for out for delivery:', emailError.message);
      }
    
    res.json({ success: true, message: 'Order marked as out for delivery', order: data });
  } catch (error) {
    console.error('Error updating order:', error);
    res.status(500).json({ success: false, message: 'Failed to update order status', error: error.message });
  }
});

// Partner marks order as delivered
// SECURITY: CRITICAL - Protected - Only authenticated Partners/Admins can mark orders as delivered
app.put('/api/partner/order/:id/delivered', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', id)
      .single();
    
    if (fetchError) throw fetchError;
    
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('orders')
      .update({
        status: 'delivered',
        delivered_at: now,
        updated_at: now
      })
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    // Send emails to customer, admin, and partner using new template system
    try {
      const orderData = {
        orderId: id.slice(0, 8).toUpperCase(),
        customer_name: order.customer_name,
        customer_email: order.customer_email,
        customer_phone: order.customer_phone,
        customer_college: order.customer_college,
        total_amount: order.total_amount,
        items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items
      };
      
      await sendEmailsToAll('orderDelivered', orderData);
    } catch (emailError) {
      console.error('Failed to send emails for delivered order:', emailError.message);
    }
    
    res.json({ success: true, message: 'Order delivered successfully', order: data });
  } catch (error) {
    console.error('Error delivering order:', error);
    res.status(500).json({ success: false, message: 'Failed to mark order as delivered', error: error.message });
  }
});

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
 * WHY THIS PREVENTS ₹1 MANIPULATION:
 * - The frontend cannot send a fake price
 * - All prices come from the database (source of truth)
 * - The razorpay_order_id is linked to the server-calculated amount
 * - Payment verification checks that paid amount matches order amount
 * ============================================================================
 */

// Create Razorpay order - SECURE VERSION
// Frontend must send: { cartItems: [{id, productType, quantity}], couponCode? }
app.post('/api/payment/create-order', async (req, res) => {
  try {
    const { cartItems, couponCode, customerId, deliverySlot, deliveryDate } = req.body;
    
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
    const slotValidation = validateDeliverySlot(deliverySlot, cartItems);
    if (!slotValidation.valid) {
      console.error('SECURITY: Invalid delivery slot:', deliverySlot);
      return res.status(400).json({
        success: false,
        message: slotValidation.message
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
    // VALIDATION: Check if partner has the selected slot active
    // ========================================================================
    try {
      const { data: activePartners } = await supabase
        .from('partners')
        .select('lunch_slot_active, evening_slot_active')
        .eq('active', true);

      if (activePartners && activePartners.length > 0) {
        const isLunchSlot = deliverySlot === DELIVERY_SLOTS.SLOT_12_2;
        const isEveningSlot = deliverySlot === DELIVERY_SLOTS.SLOT_630_9;

        if (isLunchSlot) {
          const anyPartnerHasLunch = activePartners.some(p => p.lunch_slot_active !== false);
          if (!anyPartnerHasLunch) {
            return res.status(400).json({
              success: false,
              message: 'The selected time slot is currently unavailable. The owner has stopped taking orders. Please try another slot or come tomorrow.',
              error_code: 'SLOT_UNAVAILABLE'
            });
          }
        }

        if (isEveningSlot) {
          const anyPartnerHasEvening = activePartners.some(p => p.evening_slot_active !== false);
          if (!anyPartnerHasEvening) {
            return res.status(400).json({
              success: false,
              message: 'The selected time slot is currently unavailable. The owner has stopped taking orders. Please try another slot or come tomorrow.',
              error_code: 'SLOT_UNAVAILABLE'
            });
          }
        }
      }
    } catch (slotError) {
      console.error('Error checking slot availability:', slotError);
      // Continue with order if slot check fails (fail-open for availability)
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

    for (const cartItem of cartItems) {
      let productData = null;

      // First, try to find product in server-side catalog by ID and type
      productData = getProductFromCatalog(cartItem.id, cartItem.productType || cartItem.type);
      
      // If not found by ID, try by name (fallback)
      if (!productData && cartItem.name) {
        productData = getProductByName(cartItem.name);
      }

      // If still not found, try Supabase for subscription packs (which might be in DB)
      if (!productData && (cartItem.productType === 'pack' || cartItem.isSubscription)) {
        const { data, error } = await supabase
          .from('packs')
          .select('id, name, price, is_open')
          .eq('id', cartItem.id)
          .single();
        
        if (!error && data) {
          // Check if pack is still open for purchase
          if (data.is_open === false) {
            return res.status(400).json({ 
              success: false, 
              message: `"${data.name}" is currently not available for purchase.` 
            });
          }
          productData = data;
        }
      }

      // If product still not found, reject the order
      if (!productData) {
        console.error(`SECURITY: Product not found - ID: ${cartItem.id}, Name: ${cartItem.name}, Type: ${cartItem.productType}`);
        return res.status(400).json({ 
          success: false, 
          message: `Product "${cartItem.name || cartItem.id}" not found in catalog. Please refresh your cart.` 
        });
      }

      // SECURITY: Check if product is out of stock
      if (productData.outOfStock) {
        console.error(`SECURITY: Out of stock product in cart - ${productData.name}`);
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
        price: serverPrice, // FROM SERVER CATALOG
        quantity: quantity,
        total: itemTotal,
        productType: cartItem.productType || productData.type || 'fruit',
        isSubscription: cartItem.isSubscription || productData.isSubscription || false,
        // Include image from server catalog
        image: productData.image || cartItem.image,
        // Preserve any customization data
        type: cartItem.type || productData.type,
        fruits: cartItem.fruits
      });
    }

    // ========================================================================
    // APPLY COUPON DISCOUNT (if any) - Server-side validation
    // ========================================================================
    let discountAmount = 0;
    let appliedCoupon = null;

    if (couponCode && couponCode.trim()) {
      // Validate coupon server-side (fixed: use coupon_code column)
      const { data: coupon, error: couponError } = await supabase
        .from('coupons')
        .select('*')
        .eq('coupon_code', couponCode.trim().toUpperCase())
        .eq('is_active', true)
        .single();

      if (!couponError && coupon) {
        // Check coupon validity
        const now = new Date();
        const startDate = coupon.start_date ? new Date(coupon.start_date) : null;
        const endDate = coupon.end_date ? new Date(coupon.end_date) : null;

        const isValidDate = (!startDate || now >= startDate) && (!endDate || now <= endDate);
        const hasUsesLeft = !coupon.max_uses || coupon.times_used < coupon.max_uses;

        if (isValidDate && hasUsesLeft) {
          const couponType = coupon.coupon_type || 'pack';

          if (couponType === 'combo') {
            // COMBO coupon: fixed price for product combo
            const comboProductIds = (coupon.applicable_products || []).map(String);
            const fixedComboPrice = parseFloat(coupon.fixed_combo_price);

            if (comboProductIds.length > 0 && !isNaN(fixedComboPrice)) {
              // Check how many combos can be formed
              const cartQuantitiesMap = {};
              for (const pid of comboProductIds) {
                const matchingItem = verifiedItems.find(item => String(item.id) === pid);
                cartQuantitiesMap[pid] = matchingItem ? matchingItem.quantity : 0;
              }

              const numCombos = Math.min(...comboProductIds.map(pid => cartQuantitiesMap[pid]));

              if (numCombos > 0) {
                const comboOriginalPricePerSet = comboProductIds.reduce((sum, pid) => {
                  const item = verifiedItems.find(i => String(i.id) === pid);
                  return sum + (item ? item.price : 0);
                }, 0);

                const comboOriginalTotal = comboOriginalPricePerSet * numCombos;
                const comboDiscountedTotal = fixedComboPrice * numCombos;
                discountAmount = comboOriginalTotal - comboDiscountedTotal;

                appliedCoupon = {
                  code: coupon.coupon_code,
                  discountType: 'combo',
                  discountValue: fixedComboPrice,
                  discountAmount: discountAmount
                };
              }
            }
          } else {
            // PACK coupon: percentage or flat discount (existing logic)
            let eligibleTotal = serverCalculatedTotal;

            // If coupon is product-specific, only apply to eligible items
            if (coupon.applicable_products && coupon.applicable_products.length > 0) {
              eligibleTotal = verifiedItems
                .filter(item => coupon.applicable_products.includes(String(item.id)))
                .reduce((sum, item) => sum + item.total, 0);
            }

            if (eligibleTotal > 0) {
              if (coupon.discount_type === 'percentage') {
                discountAmount = Math.round((eligibleTotal * coupon.discount_value) / 100);
              } else {
                discountAmount = Math.min(coupon.discount_value, eligibleTotal);
              }

              appliedCoupon = {
                code: coupon.coupon_code,
                discountType: coupon.discount_type,
                discountValue: coupon.discount_value,
                discountAmount: discountAmount
              };
            }
          }
        }
      }
    }

    // ========================================================================
    // CALCULATE FINAL AMOUNT - Server-side only
    // ========================================================================
    const finalAmount = Math.max(serverCalculatedTotal - discountAmount, 0);

    if (finalAmount <= 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid order amount. Please try again.' 
      });
    }

    // ========================================================================
    // CREATE RAZORPAY ORDER with server-calculated amount
    // ========================================================================
    const receiptId = `rcpt_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    
    const razorpayOptions = {
      amount: Math.round(finalAmount * 100), // Convert to paise
      currency: 'INR',
      receipt: receiptId,
      payment_capture: 1, // Auto capture
      notes: {
        customer_id: customerId || 'guest',
        items_count: verifiedItems.length,
        original_total: serverCalculatedTotal,
        discount: discountAmount,
        coupon_code: appliedCoupon?.code || ''
      }
    };
    
    const razorpayOrder = await razorpay.orders.create(razorpayOptions);

    // ========================================================================
    // STORE PENDING ORDER for verification during payment callback
    // ========================================================================
    const { data: pendingOrder, error: pendingError } = await supabase
      .from('pending_orders')
      .upsert({
        razorpay_order_id: razorpayOrder.id,
        customer_id: customerId || null,
        items: JSON.stringify(verifiedItems),
        original_amount: serverCalculatedTotal,
        discount_amount: discountAmount,
        final_amount: finalAmount,
        coupon_code: appliedCoupon?.code || null,
        delivery_slot: deliverySlot,
        delivery_date: deliveryDate,
        status: 'pending',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() // 30 min expiry
      }, {
        onConflict: 'razorpay_order_id'
      })
      .select()
      .single();

    if (pendingError) {
      console.error('Error storing pending order:', pendingError);
      // Continue anyway - verification will still work via Razorpay API
    }

    // ========================================================================
    // RETURN ORDER DETAILS - Amount shown is server-calculated
    // ========================================================================
    console.log(`✅ Secure order created: ${razorpayOrder.id} | Amount: ₹${finalAmount} (from DB)`);

    res.json({
      success: true,
      order: {
        id: razorpayOrder.id,
        amount: razorpayOrder.amount, // In paise
        amountInRupees: finalAmount,  // For display
        currency: razorpayOrder.currency,
        receipt: razorpayOrder.receipt
      },
      pricing: {
        originalTotal: serverCalculatedTotal,
        discount: discountAmount,
        finalAmount: finalAmount,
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
 * ============================================================================
 * SECURE PAYMENT VERIFICATION + ATOMIC ORDER CREATION
 * ============================================================================
 * 
 * This endpoint verifies the Razorpay payment AND creates the order in one
 * atomic operation. This prevents the retry bug where verification succeeds
 * but the separate order-creation call fails (e.g., due to network issues
 * or React re-renders after a payment.failed event).
 *
 * SECURITY CHECKS:
 * 1. Duplicate check by razorpay_payment_id (NOT order_id — one order can
 *    have multiple payment attempts)
 * 2. Verify Razorpay signature using HMAC SHA256
 * 3. Fetch actual payment from Razorpay API & confirm captured/authorized
 * 4. Verify paid amount matches the pending order amount
 * 5. Save order ONLY after all checks pass — failed payments are never stored
 * 6. Send confirmation emails
 * ============================================================================
 */
app.post('/api/payment/verify', async (req, res) => {
  try {
    console.log('========================================================');
    console.log('🔄 [VERIFY] Payment verification endpoint HIT');
    console.log('🔄 [VERIFY] Timestamp:', new Date().toISOString());
    console.log('🔄 [VERIFY] Request body keys:', Object.keys(req.body));
    console.log('🔄 [VERIFY] Body:', JSON.stringify(req.body, null, 2));
    console.log('========================================================');

    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      // Order data sent alongside payment details for atomic creation
      customer_id,
      customer_name,
      customer_email,
      customer_phone,
      customer_college,
      is_subscription,
      subscription_start_date,
      subscription_end_date
    } = req.body;

    console.log('🔍 [VERIFY] Parsed fields:', {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature: razorpay_signature ? razorpay_signature.substring(0, 12) + '...' : 'MISSING',
      customer_id,
      customer_name,
      customer_email,
      is_subscription
    });
    
    // ========================================================================
    // VALIDATION: All payment details are required
    // ========================================================================
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      console.error('🚨 [VERIFY] SECURITY: Missing payment details in verification request');
      console.error('  razorpay_order_id:', razorpay_order_id || 'MISSING');
      console.error('  razorpay_payment_id:', razorpay_payment_id || 'MISSING');
      console.error('  razorpay_signature:', razorpay_signature ? 'present' : 'MISSING');
      return res.status(400).json({ 
        success: false, 
        message: 'Missing payment details. All fields are required.' 
      });
    }
    
    if (!razorpayKeySecret) {
      console.error('🚨 [VERIFY] CRITICAL: RAZORPAY_KEY_SECRET not configured');
      return res.status(500).json({ 
        success: false, 
        message: 'Payment verification not configured' 
      });
    }

    // ========================================================================
    // STEP 1: CHECK FOR DUPLICATE by razorpay_payment_id (NOT order_id)
    // One Razorpay order can have multiple payment attempts (retries).
    // We only use payment_id as the unique reference for the orders table.
    // ========================================================================
    const { data: existingPayment } = await supabase
      .from('orders')
      .select('id, payment_id')
      .eq('payment_id', razorpay_payment_id)
      .maybeSingle();

    if (existingPayment) {
      // Fetch full order data so frontend can proceed normally
      const { data: fullOrder } = await supabase
        .from('orders')
        .select('*')
        .eq('payment_id', razorpay_payment_id)
        .single();

      console.warn(`⚠️ [VERIFY] Duplicate payment_id detected: ${razorpay_payment_id} (order ${existingPayment.id}) — returning existing order`);
      return res.json({ 
        success: true, 
        message: 'Payment already processed. Order exists.',
        duplicate: true,
        order: fullOrder
      });
    }

    console.log(`🔍 [VERIFY] No duplicate found for payment_id: ${razorpay_payment_id}`);
    
    // ========================================================================
    // STEP 2: SIGNATURE VERIFICATION using HMAC SHA256
    // ========================================================================
    const body = razorpay_order_id + '|' + razorpay_payment_id;
    const generatedSignature = crypto
      .createHmac('sha256', razorpayKeySecret)
      .update(body)
      .digest('hex');
    
    if (generatedSignature !== razorpay_signature) {
      console.error('🚨 [VERIFY] SECURITY: Invalid payment signature detected');
      console.error(`  Expected: ${generatedSignature}`);
      console.error(`  Received: ${razorpay_signature}`);
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid payment signature. Payment verification failed.' 
      });
    }

    console.log(`✅ [VERIFY] Signature verified for order: ${razorpay_order_id}`);
    
    // ========================================================================
    // STEP 3: FETCH PAYMENT FROM RAZORPAY API
    // ========================================================================
    let payment;
    try {
      payment = await razorpay.payments.fetch(razorpay_payment_id);
      console.log(`📋 [VERIFY] Razorpay payment status: ${payment.status}, amount: ${payment.amount} paise`);
    } catch (fetchError) {
      console.error('❌ [VERIFY] Error fetching payment from Razorpay:', fetchError.message);
      return res.status(500).json({ 
        success: false, 
        message: 'Could not verify payment with Razorpay. Please contact support.',
        payment_id: razorpay_payment_id
      });
    }

    // ========================================================================
    // STEP 4: VERIFY PAYMENT STATUS — only captured/authorized are valid
    // Failed / pending payments are NEVER saved to the orders table.
    // ========================================================================
    if (payment.status !== 'captured' && payment.status !== 'authorized') {
      console.error(`🚨 [VERIFY] Payment status invalid: ${payment.status}`);
      
      if (payment.status === 'failed') {
        // Do NOT store anything for failed payments
        return res.status(400).json({
          success: false,
          message: 'Payment failed at gateway. Please try again.',
          status: payment.status
        });
      }
      
      if (payment.status === 'pending') {
        return res.status(202).json({
          success: false,
          message: 'Payment is pending confirmation. Please wait.',
          status: payment.status
        });
      }
      
      return res.status(400).json({ 
        success: false, 
        message: `Payment status: ${payment.status}. Cannot proceed.`,
        status: payment.status
      });
    }

    // ========================================================================
    // STEP 5: FETCH PENDING ORDER & VERIFY AMOUNT
    // Do NOT filter by status='pending' — a retry for the same razorpay_order_id
    // should still work even if pending_orders was previously updated.
    // ========================================================================
    const { data: pendingOrder } = await supabase
      .from('pending_orders')
      .select('*')
      .eq('razorpay_order_id', razorpay_order_id)
      .single();

    if (pendingOrder) {
      const expectedAmountPaise = Math.round(pendingOrder.final_amount * 100);
      const paidAmountPaise = payment.amount;

      if (paidAmountPaise !== expectedAmountPaise) {
        console.error('🚨 [VERIFY] SECURITY ALERT: Payment amount mismatch!');
        console.error(`  Expected: ${expectedAmountPaise} paise (₹${pendingOrder.final_amount})`);
        console.error(`  Paid: ${paidAmountPaise} paise (₹${paidAmountPaise / 100})`);
        
        // Mark as suspicious
        await supabase
          .from('pending_orders')
          .update({ 
            status: 'amount_mismatch',
            actual_paid: paidAmountPaise / 100,
            updated_at: new Date().toISOString()
          })
          .eq('razorpay_order_id', razorpay_order_id);

        return res.status(400).json({ 
          success: false, 
          message: 'Payment amount mismatch detected. Please contact support.',
          error_code: 'AMOUNT_MISMATCH'
        });
      }

      // Mark pending order as paid
      await supabase
        .from('pending_orders')
        .update({ 
          status: 'paid',
          payment_id: razorpay_payment_id,
          updated_at: new Date().toISOString()
        })
        .eq('razorpay_order_id', razorpay_order_id);

      console.log(`✅ [VERIFY] Amount matched: ₹${pendingOrder.final_amount}`);
    } else {
      console.warn(`⚠️ [VERIFY] No pending order found for razorpay_order_id: ${razorpay_order_id}. Proceeding with Razorpay amount.`);
    }

    // ========================================================================
    // STEP 6: SAVE ORDER TO DATABASE (atomic — in the same request as verify)
    // This is the critical fix: order is ONLY created here, after ALL checks pass.
    // Failed payments never reach this point.
    // ========================================================================
    const orderItems = pendingOrder
      ? (typeof pendingOrder.items === 'string' ? pendingOrder.items : JSON.stringify(pendingOrder.items))
      : '[]';
    const parsedItems = pendingOrder
      ? (typeof pendingOrder.items === 'string' ? JSON.parse(pendingOrder.items) : pendingOrder.items)
      : [];
    const orderTotal = pendingOrder
      ? pendingOrder.final_amount
      : payment.amount / 100;

    // Generate delivery dates if subscription
    let delivery_dates = [];
    if (is_subscription && subscription_start_date && subscription_end_date) {
      const startDate = new Date(subscription_start_date);
      const endDate = new Date(subscription_end_date);
      let currentDate = new Date(startDate);
      let dayNumber = 0;
      
      while (currentDate <= endDate) {
        const isSunday = currentDate.getDay() === 0;
        if (!isSunday) dayNumber++;
        
        delivery_dates.push({
          date: currentDate.toISOString().split('T')[0],
          day_number: isSunday ? null : dayNumber,
          is_sunday: isSunday,
          status: isSunday ? 'NA' : 'pending',
          marked_at: null,
          marked_by: null,
          email_sent: false
        });
        
        currentDate.setDate(currentDate.getDate() + 1);
      }
    }

    // Build coupon data from pending order
    // IMPORTANT: Only include columns that EXIST in the orders table.
    // original_amount does NOT exist as a column — store it in coupon_discount context only.
    const couponData = {};
    if (pendingOrder && pendingOrder.coupon_code) {
      couponData.coupon_code = pendingOrder.coupon_code;
      couponData.coupon_discount = pendingOrder.discount_amount || 0;
      // NOTE: original_amount is NOT a column in orders table — do NOT spread it.
      // The original amount can be derived: total_amount + coupon_discount
    }

    console.log('📦 [VERIFY] Building order record...');
    console.log('  customer_id:', customer_id || pendingOrder?.customer_id || 'NULL');
    console.log('  customer_name:', customer_name || 'Customer');
    console.log('  total_amount:', orderTotal);
    console.log('  delivery_slot:', pendingOrder?.delivery_slot || 'null');
    console.log('  delivery_date:', pendingOrder?.delivery_date || 'null');
    console.log('  coupon:', couponData.coupon_code || 'none');
    console.log('  items count:', parsedItems.length);
    console.log('  is_subscription:', is_subscription || false);

    const orderRecord = {
      customer_id: customer_id || pendingOrder?.customer_id || null,
      customer_name: customer_name || 'Customer',
      customer_email: customer_email || '',
      customer_phone: customer_phone || '',
      customer_college: customer_college || '',
      items: orderItems,
      total_amount: orderTotal,
      status: 'placed',
      order_date: new Date().toISOString(),
      placed_at: new Date().toISOString(),
      payment_id: razorpay_payment_id,
      payment_method: 'razorpay',
      razorpay_order_id: razorpay_order_id,
      delivery_slot: pendingOrder?.delivery_slot || null,
      delivery_date: pendingOrder?.delivery_date || null,
      is_subscription: is_subscription || false,
      subscription_start_date: subscription_start_date || null,
      subscription_end_date: subscription_end_date || null,
      delivery_dates: JSON.stringify(delivery_dates),
      ...couponData
    };

    console.log('📦 [VERIFY] Full order record payload:', JSON.stringify(orderRecord, null, 2));

    // ========================================================================
    // DEFENSIVE INSERT: Try full record first, then fall back to minimal
    // if optional columns (delivery_slot, delivery_date, etc.) don't exist.
    // ========================================================================
    let savedOrder = null;
    let orderError = null;

    // Attempt 1: Full record
    const result1 = await supabase
      .from('orders')
      .insert([orderRecord])
      .select()
      .single();

    savedOrder = result1.data;
    orderError = result1.error;

    // If insert failed, try without optional columns that may not exist
    if (orderError) {
      console.error('⚠️ [VERIFY] Full insert failed:', orderError.message);
      console.error('  Error code:', orderError.code);
      console.error('  Error details:', orderError.details);
      console.error('  Error hint:', orderError.hint);

      // Check if it's a duplicate (unique constraint on payment_id)
      if (orderError.code === '23505') {
        const { data: dupOrder } = await supabase.from('orders').select('*').eq('payment_id', razorpay_payment_id).maybeSingle();
        if (dupOrder) {
          console.log(`✅ [VERIFY] Duplicate detected via constraint: ${dupOrder.id}`);
          return res.json({ success: true, message: 'Order already exists', duplicate: true, order: dupOrder });
        }
      }

      // Attempt 2: Minimal record without optional columns
      console.log('🔄 [VERIFY] Retrying with minimal columns...');
      const minimalRecord = {
        customer_id: customer_id || pendingOrder?.customer_id || null,
        customer_name: customer_name || 'Customer',
        customer_email: customer_email || '',
        customer_phone: customer_phone || '',
        customer_college: customer_college || '',
        items: orderItems,
        total_amount: orderTotal,
        status: 'placed',
        order_date: new Date().toISOString(),
        placed_at: new Date().toISOString(),
        payment_id: razorpay_payment_id,
        payment_method: 'razorpay',
        is_subscription: is_subscription || false,
        subscription_start_date: subscription_start_date || null,
        subscription_end_date: subscription_end_date || null,
        delivery_dates: JSON.stringify(delivery_dates)
      };

      console.log('📦 [VERIFY] Minimal order record:', JSON.stringify(minimalRecord, null, 2));

      const result2 = await supabase
        .from('orders')
        .insert([minimalRecord])
        .select()
        .single();

      savedOrder = result2.data;
      orderError = result2.error;

      if (orderError) {
        console.error('❌ [VERIFY] MINIMAL insert also failed:', orderError.message);

        // Attempt 3: Bare minimum
        console.log('🔄 [VERIFY] Trying bare minimum record...');
        const bareMinimum = {
          items: orderItems,
          total_amount: orderTotal,
          status: 'placed',
          payment_id: razorpay_payment_id,
          payment_method: 'razorpay'
        };
        const result3 = await supabase.from('orders').insert([bareMinimum]).select().single();
        savedOrder = result3.data;
        orderError = result3.error;
        if (orderError) {
          console.error('❌ [VERIFY] BARE MINIMUM insert also failed:', orderError.message);
        }
      } else {
        console.log('✅ [VERIFY] Minimal insert succeeded — run CRITICAL_MIGRATION.sql for full schema.');
      }
    }

    if (orderError) {
      console.error('❌ [VERIFY] CRITICAL: Failed to save order to database after all attempts');
      console.error('  Full error:', JSON.stringify(orderError, null, 2));
      console.error('  Order record:', JSON.stringify(orderRecord, null, 2));
      return res.status(500).json({ 
        success: false, 
        message: 'Payment verified but order creation failed. Please contact support with payment ID: ' + razorpay_payment_id,
        payment_id: razorpay_payment_id,
        error: orderError.message,
        errorCode: orderError.code,
        errorDetails: orderError.details
      });
    }

    console.log('========================================================');
    console.log(`✅ [VERIFY] ORDER SAVED SUCCESSFULLY`);
    console.log(`  Order ID: ${savedOrder.id}`);
    console.log(`  Payment ID: ${razorpay_payment_id}`);
    console.log(`  Amount: ₹${orderTotal}`);
    console.log(`  Customer: ${customer_name} (${customer_id})`);
    console.log(`  Status: ${savedOrder.status}`);
    console.log('========================================================');

    // ========================================================================
    // STEP 7: SEND CONFIRMATION EMAILS (non-blocking)
    // ========================================================================
    const orderData = {
      orderId: savedOrder.id.slice(0, 8).toUpperCase(),
      customer_name: customer_name || 'Customer',
      customer_email: customer_email || '',
      customer_phone: customer_phone || '',
      customer_college: customer_college || '',
      total_amount: orderTotal,
      items: parsedItems,
      payment_method: 'razorpay',
      partner_phone: 'Contact Soon'
    };

    if (is_subscription && subscription_start_date && subscription_end_date) {
      const packName = parsedItems.map(i => i.name).join(', ');
      const totalDeliveryDays = delivery_dates.filter(d => !d.is_sunday).length;
      const firstDeliveryDate = delivery_dates.find(d => !d.is_sunday);
      
      const subscriptionEmailData = {
        ...orderData,
        pack_name: packName,
        start_date: new Date(subscription_start_date).toLocaleDateString('en-IN', { 
          weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
        }),
        end_date: new Date(subscription_end_date).toLocaleDateString('en-IN', { 
          weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
        }),
        first_delivery_date: firstDeliveryDate ? new Date(firstDeliveryDate.date).toLocaleDateString('en-IN', { 
          weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
        }) : 'Soon',
        total_days: totalDeliveryDays
      };
      
      sendSubscriptionEmail('subscriptionStarted', subscriptionEmailData).catch(emailError => {
        console.error('⚠️ [VERIFY] Subscription email failed:', emailError.message);
      });
    } else {
      sendEmailsToAll('orderPlaced', orderData).catch(emailError => {
        console.error('⚠️ [VERIFY] Order email failed:', emailError.message);
      });
    }
    
    // ========================================================================
    // STEP 8: RETURN SUCCESS with created order
    // ========================================================================
    console.log(`🎉 [VERIFY] COMPLETE — Order ${savedOrder.id} created for payment ${razorpay_payment_id}`);
    console.log('🎉 [VERIFY] Order will appear in Admin panel at /api/admin/orders and Partner panel at /api/partner/orders');

    return res.json({
      success: true,
      message: 'Payment verified and order created successfully',
      payment: {
        id: razorpay_payment_id,
        order_id: razorpay_order_id,
        amount: payment.amount / 100,
        currency: payment.currency,
        status: payment.status,
        method: payment.method
      },
      order: savedOrder,
      pendingOrder: pendingOrder ? {
        items: parsedItems,
        originalAmount: pendingOrder.original_amount,
        discount: pendingOrder.discount_amount,
        finalAmount: pendingOrder.final_amount,
        couponCode: pendingOrder.coupon_code
      } : null
    });
    
  } catch (error) {
    console.error('========================================================');
    console.error('❌ [VERIFY] UNHANDLED ERROR in payment verify endpoint');
    console.error('  Message:', error.message);
    console.error('  Stack:', error.stack);
    console.error('  Request body:', JSON.stringify(req.body, null, 2));
    console.error('========================================================');
    res.status(500).json({ 
      success: false, 
      message: 'Failed to verify payment. Please contact support.', 
      error: error.message 
    });
  }
});

// Get Razorpay payment details
app.get('/api/payment/:paymentId', async (req, res) => {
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
app.post('/api/payment/recover', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, customer_id } = req.body;

    console.log(`🔄 [RECOVER] Recovery request for payment: ${razorpay_payment_id}, order: ${razorpay_order_id}`);

    if (!razorpay_order_id && !razorpay_payment_id) {
      return res.status(400).json({ success: false, message: 'Missing payment or order ID' });
    }

    // Check if order already exists for this payment
    if (razorpay_payment_id) {
      const { data: existingOrder } = await supabase
        .from('orders')
        .select('*')
        .eq('payment_id', razorpay_payment_id)
        .maybeSingle();

      if (existingOrder) {
        console.log(`✅ [RECOVER] Order already exists: ${existingOrder.id}`);
        return res.json({ success: true, order: existingOrder, recovered: false, message: 'Order already exists' });
      }
    }

    // Fetch payment status from Razorpay
    let payment;
    if (razorpay_payment_id) {
      try {
        payment = await razorpay.payments.fetch(razorpay_payment_id);
      } catch (fetchErr) {
        console.error(`❌ [RECOVER] Could not fetch payment ${razorpay_payment_id}:`, fetchErr.message);
        return res.status(404).json({ success: false, message: 'Payment not found in Razorpay' });
      }
    } else {
      // Try to find payment by order_id
      try {
        const razorpayOrder = await razorpay.orders.fetch(razorpay_order_id);
        const payments = await razorpay.orders.fetchPayments(razorpay_order_id);
        const capturedPayment = payments.items.find(p => p.status === 'captured' || p.status === 'authorized');
        if (!capturedPayment) {
          return res.json({ success: false, message: 'No successful payment found for this order' });
        }
        payment = capturedPayment;
      } catch (fetchErr) {
        console.error(`❌ [RECOVER] Could not fetch order ${razorpay_order_id}:`, fetchErr.message);
        return res.status(404).json({ success: false, message: 'Order not found in Razorpay' });
      }
    }

    // Only recover captured/authorized payments
    if (payment.status !== 'captured' && payment.status !== 'authorized') {
      console.log(`ℹ️ [RECOVER] Payment ${payment.id} status is ${payment.status} — not recoverable`);
      return res.json({ success: false, message: `Payment status: ${payment.status}. Not eligible for recovery.` });
    }

    // Double-check no order was created in the meantime
    const { data: raceCheck } = await supabase
      .from('orders')
      .select('id')
      .eq('payment_id', payment.id)
      .maybeSingle();

    if (raceCheck) {
      console.log(`✅ [RECOVER] Order was created between checks: ${raceCheck.id}`);
      const { data: fullOrder } = await supabase.from('orders').select('*').eq('id', raceCheck.id).maybeSingle();
      return res.json({ success: true, order: fullOrder, recovered: false, message: 'Order already exists' });
    }

    // Fetch pending order for item/pricing data
    const effectiveOrderId = payment.order_id || razorpay_order_id;
    const { data: pendingOrder } = await supabase
      .from('pending_orders')
      .select('*')
      .eq('razorpay_order_id', effectiveOrderId)
      .maybeSingle();

    if (!pendingOrder) {
      console.error(`❌ [RECOVER] No pending_order found for ${effectiveOrderId}`);
      return res.status(404).json({
        success: false,
        message: 'Pending order data not found. Please contact support with payment ID: ' + payment.id
      });
    }

    // Verify amount
    const expectedPaise = Math.round(pendingOrder.final_amount * 100);
    if (payment.amount !== expectedPaise) {
      console.error(`🚨 [RECOVER] Amount mismatch: expected ${expectedPaise}, got ${payment.amount}`);
      return res.status(400).json({ success: false, message: 'Payment amount mismatch' });
    }

    // Fetch customer data
    let customerData = { customer_name: 'Customer', customer_email: '', customer_phone: '', customer_college: '' };
    const custId = customer_id || pendingOrder.customer_id;
    if (custId) {
      const { data: customer } = await supabase
        .from('customers')
        .select('name, email, phone, college')
        .eq('id', custId)
        .single();
      if (customer) {
        customerData = {
          customer_name: customer.name || 'Customer',
          customer_email: customer.email || '',
          customer_phone: customer.phone || '',
          customer_college: customer.college || ''
        };
      }
    }

    // Build order record
    const orderItems = typeof pendingOrder.items === 'string' ? pendingOrder.items : JSON.stringify(pendingOrder.items);
    const couponData = {};
    if (pendingOrder.coupon_code) {
      couponData.coupon_code = pendingOrder.coupon_code;
      couponData.coupon_discount = pendingOrder.discount_amount || 0;
      // NOTE: original_amount is NOT a column in orders table — do NOT include it
    }

    const orderRecord = {
      customer_id: custId || null,
      ...customerData,
      items: orderItems,
      total_amount: pendingOrder.final_amount,
      status: 'placed',
      order_date: new Date().toISOString(),
      placed_at: new Date().toISOString(),
      payment_id: payment.id,
      payment_method: 'razorpay',
      razorpay_order_id: effectiveOrderId || null,
      delivery_slot: pendingOrder.delivery_slot || null,
      delivery_date: pendingOrder.delivery_date || null,
      ...couponData
    };

    console.log('📦 [RECOVER] Order record payload:', JSON.stringify(orderRecord, null, 2));

    // ── Fault-tolerant insert: full → minimal → bare minimum ──────
    let savedOrder = null;
    let orderError = null;

    // Attempt 1: Full record
    const result1 = await supabase.from('orders').insert([orderRecord]).select().single();
    savedOrder = result1.data;
    orderError = result1.error;

    if (orderError) {
      console.error(`⚠️ [RECOVER] Full insert failed: ${orderError.message} (code: ${orderError.code})`);

      // Check duplicate via constraint
      if (orderError.code === '23505') {
        const { data: dupOrder } = await supabase.from('orders').select('*').eq('payment_id', payment.id).maybeSingle();
        if (dupOrder) {
          console.log(`✅ [RECOVER] Duplicate via constraint: ${dupOrder.id}`);
          return res.json({ success: true, order: dupOrder, recovered: false, message: 'Order already exists' });
        }
      }

      // Attempt 2: Minimal record
      console.log('🔄 [RECOVER] Retrying with minimal columns...');
      const minimalRecord = {
        customer_id: orderRecord.customer_id,
        customer_name: orderRecord.customer_name || 'Customer',
        customer_email: orderRecord.customer_email || '',
        customer_phone: orderRecord.customer_phone || '',
        items: orderRecord.items,
        total_amount: orderRecord.total_amount,
        status: 'placed',
        order_date: new Date().toISOString(),
        placed_at: new Date().toISOString(),
        payment_id: payment.id,
        payment_method: 'razorpay'
      };
      const result2 = await supabase.from('orders').insert([minimalRecord]).select().single();
      savedOrder = result2.data;
      orderError = result2.error;

      if (orderError) {
        console.error(`❌ [RECOVER] Minimal insert also failed: ${orderError.message}`);
        const bareMinimum = { items: orderRecord.items, total_amount: orderRecord.total_amount, status: 'placed', payment_id: payment.id, payment_method: 'razorpay' };
        const result3 = await supabase.from('orders').insert([bareMinimum]).select().single();
        savedOrder = result3.data;
        orderError = result3.error;
      }
    }

    if (orderError) {
      console.error(`❌ [RECOVER] ALL insert attempts failed: ${orderError.message}`);
      return res.status(500).json({
        success: false,
        message: 'Recovery failed. Please contact support with payment ID: ' + payment.id
      });
    }

    // Mark pending order as paid
    await supabase
      .from('pending_orders')
      .update({ status: 'paid', payment_id: payment.id, updated_at: new Date().toISOString() })
      .eq('razorpay_order_id', effectiveOrderId);

    console.log(`✅ [RECOVER] Order recovered: ${savedOrder.id} | payment: ${payment.id}`);

    // Send confirmation emails (non-blocking)
    try {
      const parsedItems = typeof pendingOrder.items === 'string' ? JSON.parse(pendingOrder.items) : pendingOrder.items;
      sendEmailsToAll('orderPlaced', {
        orderId: savedOrder.id.slice(0, 8).toUpperCase(),
        ...customerData,
        total_amount: pendingOrder.final_amount,
        items: parsedItems,
        payment_method: 'razorpay',
        partner_phone: 'Contact Soon'
      }).catch(err => console.error('⚠️ [RECOVER] Email failed:', err.message));
    } catch (emailErr) {
      console.error('⚠️ [RECOVER] Email preparation failed:', emailErr.message);
    }

    return res.json({ success: true, order: savedOrder, recovered: true, message: 'Order recovered successfully' });

  } catch (error) {
    console.error('❌ [RECOVER] Unhandled error:', error.message);
    res.status(500).json({ success: false, message: 'Recovery failed. Please contact support.' });
  }
});

/**
 * ============================================================================
 * RAZORPAY WEBHOOK HANDLER — Safety net for order creation
 * ============================================================================
 * If the frontend /api/payment/verify call fails (network timeout, browser crash,
 * user closes tab after payment), this webhook ensures the order is still created.
 *
 * Events handled:
 *   payment.captured  → Create order from pending_order if not already created
 *   payment.failed    → Log for debugging (no order created)
 *   order.paid        → Log confirmation
 * ============================================================================
 */
app.post('/api/payment/webhook', async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    
    if (!webhookSecret) {
      console.error('🚨 [WEBHOOK] CRITICAL: RAZORPAY_WEBHOOK_SECRET not configured');
      return res.status(500).json({ error: 'Webhook not configured' });
    }
    
    // Get signature from headers
    const receivedSignature = req.headers['x-razorpay-signature'];
    
    if (!receivedSignature) {
      console.error('🚨 [WEBHOOK] Missing x-razorpay-signature header');
      return res.status(400).json({ error: 'Missing signature' });
    }
    
    // ── Obtain raw bytes ─────────────────────────────────────────────────
    // express.raw() middleware sets req.body to a Buffer on this route.
    // Fall back to req.rawBody, then to JSON.stringify for pre-parsed bodies.
    let rawBody;
    if (Buffer.isBuffer(req.body)) {
      rawBody = req.body;
    } else if (req.rawBody && Buffer.isBuffer(req.rawBody)) {
      rawBody = req.rawBody;
    } else if (typeof req.body === 'string') {
      rawBody = Buffer.from(req.body, 'utf8');
    } else if (req.body && typeof req.body === 'object') {
      rawBody = Buffer.from(JSON.stringify(req.body), 'utf8');
    }
    if (!rawBody || rawBody.length === 0) {
      console.error('🚨 [WEBHOOK-EXPRESS] Raw body not available');
      console.error('  req.body type:', typeof req.body, '| isBuffer:', Buffer.isBuffer(req.body));
      return res.status(200).json({ status: 'error', detail: 'raw_body_missing' });
    }

    // ── HMAC-SHA256 verification ─────────────────────────────────────────
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');
    
    if (receivedSignature !== expectedSignature) {
      console.error('🚨 [WEBHOOK] Invalid signature — potential fraud attempt');
      console.error('  received:', receivedSignature.substring(0, 12) + '...');
      console.error('  expected:', expectedSignature.substring(0, 12) + '...');
      return res.status(400).json({ error: 'Invalid signature' });
    }
    
    // ── Parse body (may be Buffer or already-parsed object) ──────────────
    const body = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : req.body;
    const event = body.event;
    const payload = body.payload;
    
    console.log(`🔔 [WEBHOOK] Event received: ${event}`);
    
    switch (event) {
      case 'payment.captured': {
        const paymentEntity = payload.payment.entity;
        const paymentId = paymentEntity.id;
        const razorpayOrderId = paymentEntity.order_id;
        const paidAmountPaise = paymentEntity.amount;

        console.log(`🔔 [WEBHOOK] payment.captured: ${paymentId} | order: ${razorpayOrderId} | amount: ${paidAmountPaise} paise`);

        // Check if order already exists (created by frontend verify call)
        const { data: existingOrder } = await supabase
          .from('orders')
          .select('id')
          .eq('payment_id', paymentId)
          .maybeSingle();

        if (existingOrder) {
          console.log(`✅ [WEBHOOK] Order already exists for payment ${paymentId}: ${existingOrder.id} — no action needed`);
          break;
        }

        // Order doesn't exist — frontend verify likely failed. Create from pending_order.
        console.log(`⚠️ [WEBHOOK] No order found for payment ${paymentId}. Creating from pending_order...`);

        const { data: pendingOrder } = await supabase
          .from('pending_orders')
          .select('*')
          .eq('razorpay_order_id', razorpayOrderId)
          .maybeSingle();

        if (!pendingOrder) {
          console.error(`❌ [WEBHOOK] No pending_order found for razorpay_order_id: ${razorpayOrderId}`);
          break;
        }

        // Verify amount matches
        const expectedAmountPaise = Math.round(pendingOrder.final_amount * 100);
        if (paidAmountPaise !== expectedAmountPaise) {
          console.error(`🚨 [WEBHOOK] AMOUNT MISMATCH: expected ${expectedAmountPaise} paise, got ${paidAmountPaise} paise`);
          await supabase
            .from('pending_orders')
            .update({ status: 'amount_mismatch', actual_paid: paidAmountPaise / 100, updated_at: new Date().toISOString() })
            .eq('razorpay_order_id', razorpayOrderId);
          break;
        }

        // Fetch customer info for the order record
        let customerData = { customer_name: 'Customer', customer_email: '', customer_phone: '', customer_college: '' };
        if (pendingOrder.customer_id) {
          const { data: customer } = await supabase
            .from('customers')
            .select('name, email, phone, college')
            .eq('id', pendingOrder.customer_id)
            .single();
          if (customer) {
            customerData = {
              customer_name: customer.name || 'Customer',
              customer_email: customer.email || '',
              customer_phone: customer.phone || '',
              customer_college: customer.college || ''
            };
          }
        }

        // Prepare items
        const orderItems = typeof pendingOrder.items === 'string'
          ? pendingOrder.items
          : JSON.stringify(pendingOrder.items);

        // Build coupon data
        // NOTE: original_amount is NOT a column in orders table — do NOT include it
        const couponData = {};
        if (pendingOrder.coupon_code) {
          couponData.coupon_code = pendingOrder.coupon_code;
          couponData.coupon_discount = pendingOrder.discount_amount || 0;
        }

        const orderRecord = {
          customer_id: pendingOrder.customer_id || null,
          ...customerData,
          items: orderItems,
          total_amount: pendingOrder.final_amount,
          status: 'placed',
          order_date: new Date().toISOString(),
          placed_at: new Date().toISOString(),
          payment_id: paymentId,
          payment_method: 'razorpay',
          razorpay_order_id: razorpayOrderId || null,
          delivery_slot: pendingOrder.delivery_slot || null,
          delivery_date: pendingOrder.delivery_date || null,
          ...couponData
        };

        console.log('📦 [WEBHOOK] Order record payload:', JSON.stringify(orderRecord, null, 2));

        // Double-check no order was created between our check and insert (race condition guard)
        const { data: raceCheckOrder } = await supabase
          .from('orders')
          .select('id')
          .eq('payment_id', paymentId)
          .maybeSingle();

        if (raceCheckOrder) {
          console.log(`✅ [WEBHOOK] Race condition: order was created between check and insert: ${raceCheckOrder.id}`);
          break;
        }

        // ── Fault-tolerant insert: full → minimal → bare minimum ──────
        let savedOrder = null;
        let orderError = null;

        // Attempt 1: Full record
        const result1 = await supabase.from('orders').insert([orderRecord]).select().single();
        savedOrder = result1.data;
        orderError = result1.error;

        if (orderError) {
          console.error(`⚠️ [WEBHOOK] Full insert failed: ${orderError.message} (code: ${orderError.code})`);
          
          // Check for duplicate via unique constraint
          if (orderError.code === '23505') {
            const { data: dupOrder } = await supabase.from('orders').select('id').eq('payment_id', paymentId).maybeSingle();
            if (dupOrder) {
              console.log(`✅ [WEBHOOK] Duplicate detected via constraint: ${dupOrder.id}`);
              break;
            }
          }

          // Attempt 2: Minimal record
          console.log('🔄 [WEBHOOK] Retrying with minimal columns...');
          const minimalRecord = {
            customer_id: orderRecord.customer_id,
            customer_name: orderRecord.customer_name || 'Customer',
            customer_email: orderRecord.customer_email || '',
            customer_phone: orderRecord.customer_phone || '',
            customer_college: orderRecord.customer_college || '',
            items: orderRecord.items,
            total_amount: orderRecord.total_amount,
            status: 'placed',
            order_date: new Date().toISOString(),
            placed_at: new Date().toISOString(),
            payment_id: paymentId,
            payment_method: 'razorpay'
          };
          const result2 = await supabase.from('orders').insert([minimalRecord]).select().single();
          savedOrder = result2.data;
          orderError = result2.error;

          if (orderError) {
            console.error(`❌ [WEBHOOK] Minimal insert also failed: ${orderError.message}`);
            // Attempt 3: Bare minimum
            const bareMinimum = {
              items: orderRecord.items,
              total_amount: orderRecord.total_amount,
              status: 'placed',
              payment_id: paymentId,
              payment_method: 'razorpay'
            };
            const result3 = await supabase.from('orders').insert([bareMinimum]).select().single();
            savedOrder = result3.data;
            orderError = result3.error;
          }
        }

        if (orderError) {
          console.error(`❌ [WEBHOOK] ALL INSERT ATTEMPTS FAILED: ${orderError.message}`);
          console.error('  Order record:', JSON.stringify(orderRecord, null, 2));
          break;
        }

        // Mark pending_order as paid
        await supabase
          .from('pending_orders')
          .update({ status: 'paid', payment_id: paymentId, updated_at: new Date().toISOString() })
          .eq('razorpay_order_id', razorpayOrderId);

        console.log(`✅ [WEBHOOK] Order created via webhook: ${savedOrder.id} | payment: ${paymentId}`);

        // Send confirmation emails (non-blocking)
        try {
          const parsedItems = typeof pendingOrder.items === 'string'
            ? JSON.parse(pendingOrder.items)
            : pendingOrder.items;

          const emailData = {
            orderId: savedOrder.id.slice(0, 8).toUpperCase(),
            ...customerData,
            total_amount: pendingOrder.final_amount,
            items: parsedItems,
            payment_method: 'razorpay',
            partner_phone: 'Contact Soon'
          };

          sendEmailsToAll('orderPlaced', emailData).catch(err => {
            console.error('⚠️ [WEBHOOK] Email send failed:', err.message);
          });
        } catch (emailErr) {
          console.error('⚠️ [WEBHOOK] Email preparation failed:', emailErr.message);
        }

        break;
      }

      case 'payment.failed': {
        const failedPayment = payload.payment.entity;
        console.log(`❌ [WEBHOOK] payment.failed: ${failedPayment.id} | reason: ${failedPayment.error_description || 'unknown'}`);
        // No order created for failed payments — this is correct behavior
        break;
      }

      case 'order.paid': {
        const paidOrder = payload.order.entity;
        console.log(`✅ [WEBHOOK] order.paid: ${paidOrder.id} | amount: ${paidOrder.amount_paid} paise`);
        break;
      }

      default:
        console.log(`ℹ️ [WEBHOOK] Unhandled event: ${event}`);
    }
    
    // Always respond with 200 to acknowledge receipt (Razorpay requires this)
    res.json({ status: 'ok' });
  } catch (error) {
    console.error('❌ [WEBHOOK] Processing error:', error.message);
    console.error('  Stack:', error.stack);
    // Still return 200 to prevent Razorpay from retrying endlessly
    res.status(200).json({ status: 'error_logged' });
  }
});

// Create Order (backward-compatible fallback — primary flow now uses /api/payment/verify)
// SECURITY: Protected - Only authenticated users can create orders
app.post('/api/orders', authenticateToken, async (req, res) => {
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
      delivery_date,
      is_subscription,
      subscription_start_date,
      subscription_end_date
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
      payment_method,
      is_subscription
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

    // Generate delivery dates if subscription (including Sundays marked as NA)
    let delivery_dates = [];
    if (is_subscription && subscription_start_date && subscription_end_date) {
      const startDate = new Date(subscription_start_date);
      const endDate = new Date(subscription_end_date);
      let currentDate = new Date(startDate);
      let dayNumber = 0;
      
      while (currentDate <= endDate) {
        const isSunday = currentDate.getDay() === 0;
        
        if (!isSunday) {
          dayNumber++;
        }
        
        delivery_dates.push({
          date: currentDate.toISOString().split('T')[0],
          day_number: isSunday ? null : dayNumber,
          is_sunday: isSunday,
          status: isSunday ? 'NA' : 'pending',
          marked_at: null,
          marked_by: null,
          email_sent: false
        });
        
        currentDate.setDate(currentDate.getDate() + 1);
      }
    }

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
        status: status || 'placed',
        order_date: order_date || new Date().toISOString(),
        placed_at: new Date().toISOString(),
        payment_id: payment_id || null,
        payment_method: payment_method || null,
        delivery_slot: delivery_slot || null,
        delivery_date: delivery_date || null,
        is_subscription: is_subscription || false,
        subscription_start_date: subscription_start_date || null,
        subscription_end_date: subscription_end_date || null,
        delivery_dates: JSON.stringify(delivery_dates)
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
      is_subscription: data?.is_subscription 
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
    if (is_subscription) {
      // Send subscription started email instead of regular order placed email
      const itemsList = Array.isArray(items) ? items : JSON.parse(items);
      const packName = itemsList.map(i => i.name).join(', ');
      const totalDeliveryDays = delivery_dates.filter(d => !d.is_sunday).length;
      const firstDeliveryDate = delivery_dates.find(d => !d.is_sunday);
      
      const subscriptionEmailData = {
        orderId: data.id.slice(0, 8).toUpperCase(),
        customer_name,
        customer_email,
        customer_phone,
        customer_college,
        total_amount,
        pack_name: packName,
        start_date: new Date(subscription_start_date).toLocaleDateString('en-IN', { 
          weekday: 'long', 
          year: 'numeric', 
          month: 'long', 
          day: 'numeric' 
        }),
        end_date: new Date(subscription_end_date).toLocaleDateString('en-IN', { 
          weekday: 'long', 
          year: 'numeric', 
          month: 'long', 
          day: 'numeric' 
        }),
        first_delivery_date: firstDeliveryDate ? new Date(firstDeliveryDate.date).toLocaleDateString('en-IN', { 
          weekday: 'long', 
          year: 'numeric', 
          month: 'long', 
          day: 'numeric' 
        }) : 'Soon',
        total_days: totalDeliveryDays
      };
      
      sendSubscriptionEmail('subscriptionStarted', subscriptionEmailData).catch(emailError => {
        console.error('Subscription email sending failed:', emailError.message);
      });
    } else {
      // Regular order - send standard order placed email
      sendEmailsToAll('orderPlaced', orderData).catch(emailError => {
        console.error('Email sending failed:', emailError.message);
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
      .select('*')
      .eq('customer_id', customerId)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching customer orders:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
    }

    // Parse JSON fields and ensure is_subscription flag is set
    const parsedOrders = (data || []).map(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
      
      return {
        ...order,
        items,
        delivery_dates: deliveryDates,
        is_subscription: order.is_subscription || deliveryDates.length > 0
      };
    });

    res.json({ success: true, data: parsedOrders });
  } catch (error) {
    console.error('Error fetching customer orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
  }
});

// Delete Order by ID
// SECURITY: Protected - Admins can delete any order, customers can delete their own orders
app.delete('/api/orders/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const userRole = req.user.user_metadata?.role || req.user.app_metadata?.role;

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

// Subscription Settings Storage (in-memory for now, can be moved to database later)
let subscriptionSettings = {
  isOpen: true,
  nextAvailableDate: null
};

// Get subscription settings
app.get('/api/subscription-settings', (req, res) => {
  try {
    res.json({ success: true, data: subscriptionSettings });
  } catch (error) {
    console.error('Error fetching subscription settings:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscription settings' });
  }
});

// Update subscription settings (Admin only)
// SECURITY: Protected - Only authenticated Admins can update settings
app.post('/api/subscription-settings', authenticateToken, requireRole('admin'), (req, res) => {
  try {
    const { isOpen } = req.body;
    
    subscriptionSettings.isOpen = isOpen;
    
    // If closing, set next available date to 1st of next month
    if (!isOpen) {
      const now = new Date();
      const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      subscriptionSettings.nextAvailableDate = nextMonth.toISOString();
    } else {
      subscriptionSettings.nextAvailableDate = null;
    }
    
    console.log('Subscription settings updated:', subscriptionSettings);
    res.json({ success: true, data: subscriptionSettings });
  } catch (error) {
    console.error('Error updating subscription settings:', error);
    res.status(500).json({ success: false, message: 'Failed to update subscription settings' });
  }
});

// Subscription configuration storage
let subscriptionConfig = {
  month: '',
  totalDays: 0
};

// Get subscription configuration
app.get('/api/subscription-config', (req, res) => {
  try {
    res.json({ success: true, data: subscriptionConfig });
  } catch (error) {
    console.error('Error fetching subscription config:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscription config' });
  }
});

// Save subscription configuration
// SECURITY: Protected - Only authenticated Admins can update config
app.post('/api/subscription-config', authenticateToken, requireRole('admin'), (req, res) => {
  try {
    const { month, totalDays } = req.body;
    
    subscriptionConfig = {
      month: month || '',
      totalDays: parseInt(totalDays) || 0
    };
    
    console.log('Subscription config updated:', subscriptionConfig);
    res.json({ success: true, data: subscriptionConfig });
  } catch (error) {
    console.error('Error saving subscription config:', error);
    res.status(500).json({ success: false, message: 'Failed to save subscription config' });
  }
});

// Mark day as delivered for all active subscriptions
// SECURITY: Protected - Only authenticated Admin/Partner can mark all deliveries
app.post('/api/subscriptions/mark-day-delivered', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    
    // Get all active subscription orders
    const { data: orders, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .eq('status', 'dispatched');

    if (fetchError) {
      throw fetchError;
    }

    let updatedCount = 0;

    // Update each order's delivery dates
    for (const order of orders) {
      let deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];

      // Find today's delivery and mark it as delivered
      let updated = false;
      deliveryDates = deliveryDates.map(d => {
        if (d.date === today && d.status === 'pending') {
          updated = true;
          return { ...d, status: 'delivered' };
        }
        return d;
      });

      // Update the order if any changes were made
      if (updated) {
        const { error: updateError } = await supabase
          .from('orders')
          .update({
            delivery_dates: JSON.stringify(deliveryDates)
          })
          .eq('id', order.id);

        if (!updateError) {
          updatedCount++;
        }
      }
    }

    console.log(`Marked ${updatedCount} subscriptions as delivered for ${today}`);
    res.json({ 
      success: true, 
      message: `Successfully marked ${updatedCount} subscription(s) as delivered`,
      updatedCount,
      date: today
    });
  } catch (error) {
    console.error('Error marking day delivered:', error);
    res.status(500).json({ success: false, message: 'Failed to mark deliveries', error: error.message });
  }
});

// Mark subscription delivery as delivered
// SECURITY: Protected - Only authenticated Admin/Partner can mark deliveries
app.post('/api/orders/:orderId/mark-delivery', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { date } = req.body;
    
    if (!date) {
      return res.status(400).json({ success: false, message: 'Date is required' });
    }

    // Fetch the order
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (fetchError || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Parse delivery dates
    let deliveryDates = typeof order.delivery_dates === 'string' 
      ? JSON.parse(order.delivery_dates) 
      : order.delivery_dates || [];

    // Find and update the specific date
    const dateIndex = deliveryDates.findIndex(d => d.date === date);
    if (dateIndex === -1) {
      return res.status(404).json({ success: false, message: 'Delivery date not found' });
    }

    deliveryDates[dateIndex] = {
      ...deliveryDates[dateIndex],
      status: 'delivered',
      delivered_at: new Date().toISOString()
    };

    // Update the order
    const { data: updatedOrder, error: updateError } = await supabase
      .from('orders')
      .update({ 
        delivery_dates: JSON.stringify(deliveryDates),
        updated_at: new Date().toISOString()
      })
      .eq('id', orderId)
      .select()
      .single();

    if (updateError) {
      console.error('Error updating delivery status:', updateError);
      return res.status(500).json({ success: false, message: 'Failed to update delivery status' });
    }

    res.json({ success: true, data: updatedOrder });
  } catch (error) {
    console.error('Error marking delivery:', error);
    res.status(500).json({ success: false, message: 'Failed to mark delivery', error: error.message });
  }
});

// Get next day subscription deliveries for partner
// SECURITY: Protected - Only authenticated Admin/Partner can view next-day deliveries
app.get('/api/orders/partner/next-day-deliveries', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    // Get tomorrow's date
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowDate = tomorrow.toISOString().split('T')[0];

    // Fetch all active subscription orders
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .gte('subscription_end_date', tomorrowDate)
      .lte('subscription_start_date', tomorrowDate);

    if (error) {
      console.error('Error fetching next day deliveries:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
    }

    // Filter orders that have pending delivery for tomorrow
    const nextDayDeliveries = orders.filter(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      
      return deliveryDates.some(d => d.date === tomorrowDate && d.status === 'pending');
    }).map(order => ({
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates
    }));

    res.json({ success: true, data: nextDayDeliveries, date: tomorrowDate });
  } catch (error) {
    console.error('Error fetching next day deliveries:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch deliveries', error: error.message });
  }
});

// Get subscription order details with delivery tracking
// Get subscription order details - SECURITY: Customer can view their own order details
app.get('/api/orders/:orderId/subscription-details', authenticateToken, async (req, res) => {
  try {
    const { orderId } = req.params;

    const { data: order, error } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Parse JSON fields
    const parsedOrder = {
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [],
      is_subscription: order.is_subscription || false
    };

    // Calculate remaining days (excluding Sundays)
    const today = new Date().toISOString().split('T')[0];
    const remainingDeliveries = parsedOrder.delivery_dates.filter(
      d => d.date >= today && d.status === 'pending'
    );
    
    // Find today's delivery
    const todayDelivery = parsedOrder.delivery_dates.find(d => d.date === today);

    res.json({ 
      success: true, 
      data: parsedOrder,
      remainingDays: remainingDeliveries.length,
      deliveredDays: parsedOrder.delivery_dates.filter(d => d.status === 'delivered').length,
      today_delivery: todayDelivery || null
    });
  } catch (error) {
    console.error('Error fetching subscription details:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscription details', error: error.message });
  }
});

// Get all subscriptions for partner
// SECURITY: Protected - Only authenticated Admin/Partner can view subscriptions
app.get('/api/orders/partner/subscriptions', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching subscriptions:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch subscriptions' });
    }

    const parsedOrders = orders.map(order => ({
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || []
    }));

    res.json({ success: true, data: parsedOrders });
  } catch (error) {
    console.error('Error fetching subscriptions:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscriptions', error: error.message });
  }
});

// Get all subscriptions for admin
// SECURITY: Protected - Only authenticated Admin can view all subscriptions
app.get('/api/orders/admin/subscriptions', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching subscriptions:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch subscriptions' });
    }

    const parsedOrders = orders.map(order => ({
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || []
    }));

    res.json({ success: true, data: parsedOrders });
  } catch (error) {
    console.error('Error fetching subscriptions:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscriptions', error: error.message });
  }
});

// =======================
// COUPON ENDPOINTS
// =======================

// Get all products by category (for coupon management)
// Returns products from database (fruits, packs) + static bowls
app.get('/api/products/by-category/:category', async (req, res) => {
  try {
    const { category } = req.params;
    let products = [];
    
    if (category === 'fruit') {
      const { data, error } = await supabase
        .from('fruits')
        .select('id, name, price')
        .order('name');
      
      if (error) throw error;
      products = (data || []).map(f => ({
        id: String(f.id),
        name: f.name,
        price: f.price,
        type: 'fruit'
      }));
    } else if (category === 'pack') {
      const { data, error } = await supabase
        .from('packs')
        .select('id, pack_name, cost')
        .order('pack_name');
      
      if (error) throw error;
      products = (data || []).map(p => ({
        id: String(p.id),
        name: p.pack_name,
        price: p.cost,
        type: 'pack'
      }));
    } else if (category === 'bowl') {
      // Bowls are static data (from productsData.js on frontend)
      // Define them here for the API
      products = [
        { id: '101', name: 'Vit C Bowl - Solo', price: 89, type: 'bowl' },
        { id: '102', name: 'Vit C Bowl - Duo', price: 158, type: 'bowl' },
        { id: '103', name: 'Standard Bowl - Solo', price: 69, type: 'bowl' },
        { id: '104', name: 'Standard Bowl - Duo', price: 138, type: 'bowl' }
      ];
    } else {
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid category. Must be: fruit, pack, or bowl' 
      });
    }
    
    res.json({ success: true, products });
  } catch (error) {
    console.error('Error fetching products by category:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch products' });
  }
});

// Get all coupons (Admin)
// SECURITY: Protected - Only authenticated Admins can view coupons
app.get('/api/admin/coupons', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('coupons')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, coupons: data });
  } catch (error) {
    console.error('Error fetching coupons:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch coupons' });
  }
});

// Create coupon (Admin) - Supports PACK and COMBO coupon types
// SECURITY: Protected - Only authenticated Admins can create coupons
app.post('/api/admin/coupons', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { couponCode, discountType, discountValue, couponType, applicableProducts, applicableProductNames, fixedComboPrice, endDate } = req.body;
    
    const type = couponType || 'pack'; // Default to pack for backward compatibility

    // Validate coupon type
    if (!['pack', 'combo'].includes(type)) {
      return res.status(400).json({ 
        success: false, 
        message: 'couponType must be either "pack" or "combo"' 
      });
    }
    
    // Validate required fields
    if (!couponCode) {
      return res.status(400).json({ 
        success: false, 
        message: 'Coupon code is required' 
      });
    }

    // --- PACK coupon validation ---
    if (type === 'pack') {
      if (!discountType || !discountValue) {
        return res.status(400).json({ 
          success: false, 
          message: 'Required fields for pack coupon: discountType, discountValue' 
        });
      }
      if (!['percentage', 'flat'].includes(discountType)) {
        return res.status(400).json({ 
          success: false, 
          message: 'discountType must be either "percentage" or "flat"' 
        });
      }
      const discountVal = parseFloat(discountValue);
      if (isNaN(discountVal) || discountVal <= 0) {
        return res.status(400).json({ 
          success: false, 
          message: 'Discount value must be a positive number' 
        });
      }
      if (discountType === 'percentage' && discountVal > 100) {
        return res.status(400).json({ 
          success: false, 
          message: 'Percentage discount cannot exceed 100%' 
        });
      }
    }

    // --- COMBO coupon validation ---
    if (type === 'combo') {
      if (!fixedComboPrice || parseFloat(fixedComboPrice) <= 0) {
        return res.status(400).json({ 
          success: false, 
          message: 'Fixed combo price is required and must be a positive number' 
        });
      }
      if (!applicableProducts || !Array.isArray(applicableProducts) || applicableProducts.length < 2) {
        return res.status(400).json({ 
          success: false, 
          message: 'Combo coupon requires at least 2 applicable products' 
        });
      }
      // Validate that all product IDs exist in PRODUCT_CATALOG
      const allProducts = [
        ...PRODUCT_CATALOG.fruits,
        ...PRODUCT_CATALOG.packs,
        ...PRODUCT_CATALOG.bowls,
        ...PRODUCT_CATALOG.refreshments,
        ...PRODUCT_CATALOG.fastfoods
      ];
      for (const pid of applicableProducts) {
        const found = allProducts.find(p => String(p.id) === String(pid));
        if (!found) {
          return res.status(400).json({ 
            success: false, 
            message: `Product ID ${pid} not found in catalog` 
          });
        }
      }
    }
    
    // Check if coupon code already exists
    const { data: existing } = await supabase
      .from('coupons')
      .select('coupon_code')
      .eq('coupon_code', couponCode.toUpperCase())
      .maybeSingle();
    
    if (existing) {
      return res.status(400).json({ 
        success: false, 
        message: 'Coupon code already exists' 
      });
    }
    
    // Build insert data based on type
    const insertData = {
      coupon_code: couponCode.toUpperCase(),
      coupon_type: type,
      is_active: true
    };

    if (type === 'pack') {
      insertData.product_name = 'Vit C Pack - Solo, Standard Pack - Solo';
      insertData.product_type = 'pack';
      insertData.discount_type = discountType;
      insertData.discount_value = parseFloat(discountValue);
    } else if (type === 'combo') {
      // Calculate the actual discount amount for combo (original total - combo price)
      const allProducts = [
        ...PRODUCT_CATALOG.fruits,
        ...PRODUCT_CATALOG.packs,
        ...PRODUCT_CATALOG.bowls,
        ...PRODUCT_CATALOG.refreshments,
        ...PRODUCT_CATALOG.fastfoods
      ];
      const comboOriginalTotal = applicableProducts.reduce((sum, pid) => {
        const product = allProducts.find(p => String(p.id) === String(pid));
        return sum + (product ? product.price : 0);
      }, 0);
      const comboDiscount = comboOriginalTotal - parseFloat(fixedComboPrice);

      insertData.product_name = (applicableProductNames || []).join(', ');
      insertData.product_type = 'combo';
      insertData.discount_type = 'combo';
      insertData.discount_value = Math.max(comboDiscount, 0); // Store actual savings amount (≥0)
      insertData.applicable_products = applicableProducts.map(String);
      insertData.applicable_product_names = applicableProductNames || [];
      insertData.fixed_combo_price = parseFloat(fixedComboPrice);
    }

    if (endDate) {
      insertData.end_date = endDate;
    }

    console.log('Creating coupon with data:', JSON.stringify(insertData, null, 2));

    const { data, error } = await supabase
      .from('coupons')
      .insert([insertData])
      .select()
      .single();
    
    if (error) {
      console.error('Supabase insert error:', error);
      throw error;
    }
    
    res.json({ success: true, coupon: data, message: 'Coupon created successfully' });
  } catch (error) {
    console.error('Error creating coupon:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to create coupon' });
  }
});

// Update coupon status (Admin)
// SECURITY: Protected - Only authenticated Admins can update coupons
app.put('/api/admin/coupons/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { isActive, discountType, discountValue } = req.body;
    
    const updateData = { updated_at: new Date().toISOString() };
    
    if (typeof isActive === 'boolean') {
      updateData.is_active = isActive;
    }
    
    if (discountType) {
      updateData.discount_type = discountType;
    }
    
    if (discountValue) {
      updateData.discount_value = parseFloat(discountValue);
    }
    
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

// Delete coupon (Admin)
// SECURITY: Protected - Only authenticated Admins can delete coupons
app.delete('/api/admin/coupons/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('coupons')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Coupon deleted successfully' });
  } catch (error) {
    console.error('Error deleting coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to delete coupon' });
  }
});

// Validate coupon (Customer - used during checkout)
// Supports PACK coupons (Solo packs) and COMBO coupons (product combos)
app.post('/api/coupon/validate', async (req, res) => {
  try {
    const { couponCode, cartItems } = req.body;
    
    // Solo packs that are eligible for pack coupons
    const SOLO_PACK_NAMES = ['Vit C Pack - Solo', 'Standard Pack - Solo'];
    
    // Validate input
    if (!couponCode || typeof couponCode !== 'string') {
      return res.status(400).json({ 
        success: false, 
        message: 'Coupon code is required' 
      });
    }
    
    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Cart items are required' 
      });
    }
    
    console.log('Validating coupon:', couponCode.toUpperCase());
    console.log('Cart items:', JSON.stringify(cartItems, null, 2));
    
    // Fetch the coupon
    const { data: coupon, error } = await supabase
      .from('coupons')
      .select('*')
      .eq('coupon_code', couponCode.toUpperCase())
      .maybeSingle();
    
    if (error) {
      console.error('Supabase error:', error);
      throw error;
    }
    
    // Check if coupon exists
    if (!coupon) {
      return res.status(404).json({ 
        success: false, 
        message: 'Invalid coupon code' 
      });
    }
    
    console.log('Found coupon:', JSON.stringify(coupon, null, 2));
    
    // Check if coupon is active
    if (!coupon.is_active) {
      return res.status(400).json({ 
        success: false, 
        message: 'This coupon is no longer active' 
      });
    }

    // Check expiry date if set
    if (coupon.end_date) {
      const now = new Date();
      const endDate = new Date(coupon.end_date);
      if (now > endDate) {
        return res.status(400).json({ 
          success: false, 
          message: 'This coupon has expired' 
        });
      }
    }

    // Determine coupon type (default to 'pack' for backward compatibility)
    const couponType = coupon.coupon_type || 'pack';

    // ============================
    // COMBO COUPON VALIDATION
    // ============================
    if (couponType === 'combo') {
      const comboProductIds = (coupon.applicable_products || []).map(String);
      const comboProductNames = coupon.applicable_product_names || [];
      const fixedComboPrice = parseFloat(coupon.fixed_combo_price);

      if (!comboProductIds.length || isNaN(fixedComboPrice)) {
        return res.status(400).json({ 
          success: false, 
          message: 'Invalid combo coupon configuration' 
        });
      }

      // Verify products from server PRODUCT_CATALOG (don't trust frontend prices)
      const allCatalogProducts = [
        ...PRODUCT_CATALOG.fruits,
        ...PRODUCT_CATALOG.packs,
        ...PRODUCT_CATALOG.bowls,
        ...PRODUCT_CATALOG.refreshments,
        ...PRODUCT_CATALOG.fastfoods
      ];

      // Build a map of combo product IDs to their server prices
      const comboProductMap = {};
      for (const pid of comboProductIds) {
        const catalogProduct = allCatalogProducts.find(p => String(p.id) === pid);
        if (!catalogProduct) {
          return res.status(400).json({ 
            success: false, 
            message: 'Combo coupon references invalid product' 
          });
        }
        comboProductMap[pid] = catalogProduct;
      }

      // Check how many valid combos can be formed from the cart
      // Each combo needs exactly 1 of each applicable product
      // Find cart items matching each combo product ID
      const cartQuantities = {};
      for (const pid of comboProductIds) {
        const matchingItem = cartItems.find(item => String(item.id) === pid);
        cartQuantities[pid] = matchingItem ? (parseInt(matchingItem.quantity) || 1) : 0;
      }

      // Check if at least one of each product is present
      const missingProducts = comboProductIds.filter(pid => cartQuantities[pid] === 0);
      if (missingProducts.length > 0) {
        const missingNames = missingProducts.map(pid => comboProductMap[pid].name);
        return res.status(400).json({ 
          success: false, 
          message: `Coupon applicable only for ${comboProductNames.join(' + ')} combo. Missing: ${missingNames.join(', ')}` 
        });
      }

      // Calculate how many complete combos can be formed
      const numCombos = Math.min(...comboProductIds.map(pid => cartQuantities[pid]));

      // Calculate the original total for combo products (server prices)
      const comboOriginalPricePerSet = comboProductIds.reduce((sum, pid) => {
        return sum + comboProductMap[pid].price;
      }, 0);

      const comboOriginalTotal = comboOriginalPricePerSet * numCombos;
      const comboDiscountedTotal = fixedComboPrice * numCombos;
      const discountAmount = comboOriginalTotal - comboDiscountedTotal;

      // Calculate full cart total using SERVER prices
      let originalTotal = 0;
      for (const item of cartItems) {
        const catalogProduct = allCatalogProducts.find(p => String(p.id) === String(item.id));
        const serverPrice = catalogProduct ? catalogProduct.price : (parseFloat(item.price) || 0);
        const qty = parseInt(item.quantity) || 1;
        originalTotal += serverPrice * qty;
      }

      // The remaining units (beyond combos) are at regular price
      // e.g., 2 Vit C Bowls + 1 Coconut Juice = 1 combo at ₹189 + 1 extra Vit C Bowl at ₹99
      const finalTotal = originalTotal - discountAmount;

      const eligibleItems = comboProductIds.map(pid => {
        const cartItem = cartItems.find(item => String(item.id) === pid);
        return {
          id: pid,
          name: comboProductMap[pid].name,
          price: comboProductMap[pid].price,
          quantity: parseInt(cartItem.quantity) || 1
        };
      });

      console.log('Combo coupon validation result:', {
        numCombos,
        comboOriginalPricePerSet,
        comboOriginalTotal,
        comboDiscountedTotal,
        discountAmount,
        originalTotal,
        finalTotal
      });

      return res.json({
        success: true,
        message: `Combo applied! ${numCombos} combo${numCombos > 1 ? 's' : ''} at ₹${fixedComboPrice} each. You save ₹${discountAmount}!`,
        coupon: {
          code: coupon.coupon_code,
          category: 'combo',
          couponType: 'combo',
          applicableProducts: comboProductIds,
          applicableProductNames: comboProductNames,
          discountType: 'combo',
          discountValue: fixedComboPrice,
          fixedComboPrice: fixedComboPrice,
          numCombos: numCombos
        },
        eligibleItems: eligibleItems,
        pricing: {
          comboOriginalPricePerSet,
          comboDiscountedTotal,
          eligibleTotal: comboOriginalTotal,
          discountAmount,
          originalTotal,
          finalTotal
        }
      });
    }

    // ============================
    // PACK COUPON VALIDATION (existing logic)
    // ============================
    // Find all eligible items in cart - ONLY Solo packs
    const eligibleItems = cartItems.filter(item => {
      const itemName = item.name || '';
      
      // Check if item name matches any Solo pack
      const isSoloPack = SOLO_PACK_NAMES.some(soloPack => 
        itemName.toLowerCase() === soloPack.toLowerCase()
      );
      
      console.log(`Item "${itemName}": isSoloPack=${isSoloPack}`);
      
      return isSoloPack;
    });
    
    console.log('Eligible items:', eligibleItems.length);
    
    if (eligibleItems.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Coupon valid only for: Vit C Pack - Solo, Standard Pack - Solo. Add a Solo pack to your cart to use this coupon.',
        eligibleProducts: SOLO_PACK_NAMES
      });
    }
    
    // Calculate discount for eligible items only using SERVER prices
    const allCatalogProductsPack = [
      ...PRODUCT_CATALOG.fruits,
      ...PRODUCT_CATALOG.packs,
      ...PRODUCT_CATALOG.bowls,
      ...PRODUCT_CATALOG.refreshments,
      ...PRODUCT_CATALOG.fastfoods
    ];

    const eligibleTotal = eligibleItems.reduce((sum, item) => {
      const catalogProduct = allCatalogProductsPack.find(p => String(p.id) === String(item.id));
      const price = catalogProduct ? catalogProduct.price : (parseFloat(item.price) || 0);
      const quantity = parseInt(item.quantity) || 1;
      return sum + (price * quantity);
    }, 0);
    
    let discountAmount = 0;
    
    if (coupon.discount_type === 'percentage') {
      discountAmount = Math.round((eligibleTotal * coupon.discount_value) / 100);
    } else {
      // Flat discount
      discountAmount = Math.min(coupon.discount_value, eligibleTotal);
    }
    
    // Ensure discount doesn't exceed eligible total
    discountAmount = Math.min(discountAmount, eligibleTotal);
    
    // Calculate totals using server prices
    const originalTotal = cartItems.reduce((sum, item) => {
      const catalogProduct = allCatalogProductsPack.find(p => String(p.id) === String(item.id));
      const price = catalogProduct ? catalogProduct.price : (parseFloat(item.price) || 0);
      const quantity = parseInt(item.quantity) || 1;
      return sum + (price * quantity);
    }, 0);
    const finalTotal = originalTotal - discountAmount;
    
    console.log('Pack coupon validation result:', {
      eligibleItems: eligibleItems.map(i => i.name),
      eligibleTotal,
      discountAmount,
      originalTotal,
      finalTotal
    });
    
    res.json({
      success: true,
      message: `Coupon applied! ₹${discountAmount} off on ${eligibleItems.map(i => i.name).join(', ')}`,
      coupon: {
        code: coupon.coupon_code,
        category: 'pack',
        couponType: 'pack',
        applicableProducts: ['1', '3'],
        applicableProductNames: SOLO_PACK_NAMES,
        discountType: coupon.discount_type,
        discountValue: coupon.discount_value
      },
      eligibleItems: eligibleItems.map(item => ({
        id: item.id,
        name: item.name,
        price: item.price,
        quantity: item.quantity
      })),
      pricing: {
        eligibleTotal,
        discountAmount,
        originalTotal,
        finalTotal
      }
    });
  } catch (error) {
    console.error('Error validating coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to validate coupon. Please try again.' });
  }
});

// =======================
// SUBSCRIPTION DELIVERY TRACKING ENDPOINTS
// =======================

// Helper function to generate delivery dates with proper structure
function generateSubscriptionDeliveryDates(startDate, endDate) {
  const deliveryDates = [];
  const start = new Date(startDate);
  const end = new Date(endDate);
  let currentDate = new Date(start);
  let dayNumber = 0;
  
  while (currentDate <= end) {
    const isSunday = currentDate.getDay() === 0;
    
    if (!isSunday) {
      dayNumber++;
    }
    
    deliveryDates.push({
      date: currentDate.toISOString().split('T')[0],
      day_number: isSunday ? null : dayNumber,
      is_sunday: isSunday,
      status: isSunday ? 'NA' : 'pending',
      marked_at: null,
      marked_by: null,
      email_sent: false
    });
    
    currentDate.setDate(currentDate.getDate() + 1);
  }
  
  return deliveryDates;
}

// Get today's subscription deliveries for partner (TODAY only, not Sundays)
// SECURITY: Protected - Only authenticated Partners/Admins can view deliveries
app.get('/api/subscription/partner/today-deliveries', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const today = new Date();
    const todayDate = today.toISOString().split('T')[0];
    const isSunday = today.getDay() === 0;
    
    // No deliveries on Sunday
    if (isSunday) {
      return res.json({ 
        success: true, 
        data: [], 
        date: todayDate,
        message: 'No deliveries on Sundays'
      });
    }

    // Fetch all active subscription orders
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .lte('subscription_start_date', todayDate)
      .gte('subscription_end_date', todayDate);

    if (error) {
      console.error('Error fetching today deliveries:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
    }

    // Filter orders that have pending or out_for_delivery status for today
    const todayDeliveries = orders.filter(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      
      const todayDelivery = deliveryDates.find(d => d.date === todayDate);
      // Show only pending or out_for_delivery (not delivered or NA)
      return todayDelivery && (todayDelivery.status === 'pending' || todayDelivery.status === 'out_for_delivery');
    }).map(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      
      const todayDelivery = deliveryDates.find(d => d.date === todayDate);
      const deliveredCount = deliveryDates.filter(d => d.status === 'delivered').length;
      const pendingCount = deliveryDates.filter(d => d.status === 'pending').length;
      
      return {
        ...order,
        items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
        delivery_dates: deliveryDates,
        today_delivery: todayDelivery,
        delivered_count: deliveredCount,
        remaining_count: pendingCount
      };
    });

    res.json({ success: true, data: todayDeliveries, date: todayDate });
  } catch (error) {
    console.error('Error fetching today deliveries:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch deliveries', error: error.message });
  }
});

// Partner/Admin marks subscription delivery as "Out for Delivery"
// SECURITY: CRITICAL - Protected - Only authenticated Partners/Admins can mark out for delivery
app.post('/api/subscription/:orderId/out-for-delivery', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { date, role, userId, userName } = req.body;
    
    if (!date) {
      return res.status(400).json({ success: false, message: 'Date is required' });
    }
    
    // Check if it's Sunday
    const deliveryDate = new Date(date);
    if (deliveryDate.getDay() === 0) {
      return res.status(400).json({ success: false, message: 'Cannot mark delivery on Sunday' });
    }
    
    // Check if date is today or in the past (not future)
    const today = new Date().toISOString().split('T')[0];
    if (date > today) {
      return res.status(400).json({ success: false, message: 'Cannot mark future dates' });
    }

    // Fetch the order
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (fetchError || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (!order.is_subscription) {
      return res.status(400).json({ success: false, message: 'This is not a subscription order' });
    }

    // Parse delivery dates
    let deliveryDates = typeof order.delivery_dates === 'string' 
      ? JSON.parse(order.delivery_dates) 
      : order.delivery_dates || [];

    // Find and update the specific date
    const dateIndex = deliveryDates.findIndex(d => d.date === date);
    if (dateIndex === -1) {
      return res.status(404).json({ success: false, message: 'Delivery date not found in subscription' });
    }

    const currentDelivery = deliveryDates[dateIndex];
    
    if (currentDelivery.is_sunday) {
      return res.status(400).json({ success: false, message: 'Cannot update Sunday deliveries' });
    }
    
    if (currentDelivery.status === 'delivered') {
      return res.status(400).json({ success: false, message: 'This delivery has already been completed' });
    }

    // Update status to out_for_delivery
    deliveryDates[dateIndex] = {
      ...currentDelivery,
      status: 'out_for_delivery',
      marked_at: new Date().toISOString(),
      marked_by: role || 'partner'
    };

    // Update the order
    const { data: updatedOrder, error: updateError } = await supabase
      .from('orders')
      .update({ 
        delivery_dates: JSON.stringify(deliveryDates),
        updated_at: new Date().toISOString()
      })
      .eq('id', orderId)
      .select()
      .single();

    if (updateError) {
      console.error('Error updating delivery status:', updateError);
      return res.status(500).json({ success: false, message: 'Failed to update delivery status' });
    }

    // Log the action
    await supabase.from('subscription_delivery_logs').insert([{
      order_id: orderId,
      delivery_date: date,
      day_number: currentDelivery.day_number,
      previous_status: currentDelivery.status,
      new_status: 'out_for_delivery',
      changed_by_role: role || 'partner',
      changed_by_id: userId || null,
      changed_by_name: userName || null
    }]).catch(err => console.error('Failed to log delivery action:', err));

    // Send email notification (if not already sent for this status)
    if (!currentDelivery.email_sent) {
      const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
      const packName = items.map(i => i.name).join(', ');
      const remainingDays = deliveryDates.filter(d => d.status === 'pending').length;
      const totalDays = deliveryDates.filter(d => !d.is_sunday).length;
      
      const emailData = {
        customer_name: order.customer_name,
        customer_email: order.customer_email,
        pack_name: packName,
        day_number: currentDelivery.day_number,
        total_days: totalDays,
        delivery_date: new Date(date).toLocaleDateString('en-IN', { 
          weekday: 'long', 
          year: 'numeric', 
          month: 'long', 
          day: 'numeric' 
        }),
        remaining_days: remainingDays,
        marked_by: userName || role || 'Partner'
      };
      
      sendSubscriptionEmail('subscriptionOutForDelivery', emailData).catch(err => {
        console.error('Failed to send out for delivery email:', err);
      });
    }

    res.json({ success: true, message: 'Marked as out for delivery', data: updatedOrder });
  } catch (error) {
    console.error('Error marking out for delivery:', error);
    res.status(500).json({ success: false, message: 'Failed to update delivery status', error: error.message });
  }
});

// Partner/Admin marks subscription delivery as "Delivered"
// SECURITY: CRITICAL - Protected - Only authenticated Partners/Admins can mark as delivered
app.post('/api/subscription/:orderId/delivered', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { date, role, userId, userName } = req.body;
    
    if (!date) {
      return res.status(400).json({ success: false, message: 'Date is required' });
    }
    
    // Check if it's Sunday
    const deliveryDate = new Date(date);
    if (deliveryDate.getDay() === 0) {
      return res.status(400).json({ success: false, message: 'Cannot mark delivery on Sunday' });
    }
    
    // Check if date is today or in the past (not future)
    const today = new Date().toISOString().split('T')[0];
    if (date > today) {
      return res.status(400).json({ success: false, message: 'Cannot mark future dates as delivered' });
    }

    // Fetch the order
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (fetchError || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (!order.is_subscription) {
      return res.status(400).json({ success: false, message: 'This is not a subscription order' });
    }

    // Parse delivery dates
    let deliveryDates = typeof order.delivery_dates === 'string' 
      ? JSON.parse(order.delivery_dates) 
      : order.delivery_dates || [];

    // Find and update the specific date
    const dateIndex = deliveryDates.findIndex(d => d.date === date);
    if (dateIndex === -1) {
      return res.status(404).json({ success: false, message: 'Delivery date not found in subscription' });
    }

    const currentDelivery = deliveryDates[dateIndex];
    
    if (currentDelivery.is_sunday) {
      return res.status(400).json({ success: false, message: 'Cannot update Sunday deliveries' });
    }
    
    if (currentDelivery.status === 'delivered') {
      return res.status(400).json({ success: false, message: 'This delivery has already been completed' });
    }

    // Update status to delivered
    deliveryDates[dateIndex] = {
      ...currentDelivery,
      status: 'delivered',
      marked_at: new Date().toISOString(),
      marked_by: role || 'partner',
      email_sent: true
    };

    // Update the order
    const { data: updatedOrder, error: updateError } = await supabase
      .from('orders')
      .update({ 
        delivery_dates: JSON.stringify(deliveryDates),
        updated_at: new Date().toISOString()
      })
      .eq('id', orderId)
      .select()
      .single();

    if (updateError) {
      console.error('Error updating delivery status:', updateError);
      return res.status(500).json({ success: false, message: 'Failed to update delivery status' });
    }

    // Log the action
    await supabase.from('subscription_delivery_logs').insert([{
      order_id: orderId,
      delivery_date: date,
      day_number: currentDelivery.day_number,
      previous_status: currentDelivery.status,
      new_status: 'delivered',
      changed_by_role: role || 'partner',
      changed_by_id: userId || null,
      changed_by_name: userName || null,
      email_sent_to_customer: true,
      email_sent_to_admin: true
    }]).catch(err => console.error('Failed to log delivery action:', err));

    // Send email notification
    const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
    const packName = items.map(i => i.name).join(', ');
    const deliveredDays = deliveryDates.filter(d => d.status === 'delivered').length;
    const remainingDays = deliveryDates.filter(d => d.status === 'pending').length;
    const totalDays = deliveryDates.filter(d => !d.is_sunday).length;
    
    const emailData = {
      customer_name: order.customer_name,
      customer_email: order.customer_email,
      pack_name: packName,
      day_number: currentDelivery.day_number,
      total_days: totalDays,
      delivered_days: deliveredDays,
      delivery_date: new Date(date).toLocaleDateString('en-IN', { 
        weekday: 'long', 
        year: 'numeric', 
        month: 'long', 
        day: 'numeric' 
      }),
      remaining_days: remainingDays,
      marked_by: userName || role || 'Partner'
    };
    
    sendSubscriptionEmail('subscriptionDelivered', emailData).catch(err => {
      console.error('Failed to send delivered email:', err);
    });

    res.json({ success: true, message: 'Marked as delivered', data: updatedOrder });
  } catch (error) {
    console.error('Error marking as delivered:', error);
    res.status(500).json({ success: false, message: 'Failed to update delivery status', error: error.message });
  }
});

// Admin: Get all subscription orders with delivery details
// SECURITY: Protected - Only authenticated Admins can view all subscriptions
app.get('/api/subscription/admin/all', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching subscription orders:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch subscriptions' });
    }

    const parsedOrders = orders.map(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      
      const deliveredCount = deliveryDates.filter(d => d.status === 'delivered').length;
      const pendingCount = deliveryDates.filter(d => d.status === 'pending').length;
      const outForDeliveryCount = deliveryDates.filter(d => d.status === 'out_for_delivery').length;
      const totalDeliveryDays = deliveryDates.filter(d => !d.is_sunday).length;
      
      return {
        ...order,
        items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
        delivery_dates: deliveryDates,
        stats: {
          delivered: deliveredCount,
          pending: pendingCount,
          out_for_delivery: outForDeliveryCount,
          total: totalDeliveryDays
        }
      };
    });

    res.json({ success: true, data: parsedOrders });
  } catch (error) {
    console.error('Error fetching subscriptions:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscriptions', error: error.message });
  }
});

// Admin: Update subscription pack settings (month, year, dates)
// SECURITY: Protected - Only authenticated Admins can update pack settings
app.post('/api/subscription/admin/pack-settings', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { packId, subscriptionMonth, subscriptionYear, startDate, endDate } = req.body;
    
    if (!packId || !subscriptionMonth || !subscriptionYear || !startDate || !endDate) {
      return res.status(400).json({ 
        success: false, 
        message: 'All fields required: packId, subscriptionMonth, subscriptionYear, startDate, endDate' 
      });
    }

    // Validate dates
    const start = new Date(startDate);
    const end = new Date(endDate);
    
    if (end < start) {
      return res.status(400).json({ success: false, message: 'End date must be after start date' });
    }

    // Generate delivery dates
    const deliveryDates = generateSubscriptionDeliveryDates(startDate, endDate);
    const totalDeliveryDays = deliveryDates.filter(d => !d.is_sunday).length;

    // Upsert pack settings
    const { data, error } = await supabase
      .from('subscription_pack_settings')
      .upsert([{
        pack_id: packId,
        subscription_month: subscriptionMonth,
        subscription_year: subscriptionYear,
        start_date: startDate,
        end_date: endDate,
        total_delivery_days: totalDeliveryDays,
        updated_at: new Date().toISOString()
      }], { onConflict: 'pack_id,subscription_month,subscription_year' })
      .select()
      .single();

    if (error) {
      console.error('Error saving pack settings:', error);
      return res.status(500).json({ success: false, message: 'Failed to save settings' });
    }

    res.json({ 
      success: true, 
      data,
      deliveryDates,
      totalDeliveryDays
    });
  } catch (error) {
    console.error('Error saving pack settings:', error);
    res.status(500).json({ success: false, message: 'Failed to save settings', error: error.message });
  }
});

// Admin: Get subscription pack settings
// SECURITY: Protected - Only authenticated Admin can view pack settings  
app.get('/api/subscription/admin/pack-settings/:packId', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { packId } = req.params;
    
    const { data, error } = await supabase
      .from('subscription_pack_settings')
      .select('*')
      .eq('pack_id', packId)
      .eq('is_active', true)
      .order('subscription_year', { ascending: false })
      .order('subscription_month', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error('Error fetching pack settings:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch settings' });
    }

    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching pack settings:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch settings', error: error.message });
  }
});

// Customer: Get detailed subscription tracking with calendar data
app.get('/api/subscription/customer/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    const { data: order, error } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Check if subscription - still return data but flag it
    const isSubscription = order.is_subscription === true || 
      (order.delivery_dates && (
        (typeof order.delivery_dates === 'string' && order.delivery_dates.length > 2) ||
        (Array.isArray(order.delivery_dates) && order.delivery_dates.length > 0)
      ));

    // Parse JSON fields
    const deliveryDates = typeof order.delivery_dates === 'string' 
      ? JSON.parse(order.delivery_dates) 
      : order.delivery_dates || [];
    
    const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;

    // Calculate stats
    const today = new Date().toISOString().split('T')[0];
    const deliveredCount = deliveryDates.filter(d => d.status === 'delivered').length;
    const pendingCount = deliveryDates.filter(d => d.status === 'pending' && d.date >= today).length;
    const outForDeliveryCount = deliveryDates.filter(d => d.status === 'out_for_delivery').length;
    const totalDeliveryDays = deliveryDates.filter(d => !d.is_sunday).length;
    
    // Find today's delivery
    const todayDelivery = deliveryDates.find(d => d.date === today && !d.is_sunday);
    const currentDayNumber = todayDelivery ? todayDelivery.day_number : null;

    res.json({ 
      success: true, 
      order: {
        ...order,
        items,
        delivery_dates: deliveryDates,
        is_subscription: isSubscription
      },
      stats: {
        delivered: deliveredCount,
        remaining: pendingCount,
        out_for_delivery: outForDeliveryCount,
        total: totalDeliveryDays,
        current_day: currentDayNumber
      },
      today_delivery: todayDelivery || null,
      is_subscription: isSubscription
    });
  } catch (error) {
    console.error('Error fetching subscription details:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscription details', error: error.message });
  }
});

// ============================================
// SUBSCRIPTION BATCH DELIVERY - FEBRUARY 2026
// Hardcoded subscription period: Feb 2 - Feb 28, 2026
// Sundays (no delivery): Feb 8, 15, 22
// ============================================

// Get hardcoded February 2026 subscription calendar
const getFebruary2026Calendar = () => {
  const deliveryDates = [];
  let dayNumber = 0;
  
  // February 2026: Feb 2 (Monday) to Feb 28 (Saturday)
  // Sundays: Feb 8, 15, 22 (no delivery)
  for (let day = 2; day <= 28; day++) {
    const dateStr = `2026-02-${day.toString().padStart(2, '0')}`;
    const date = new Date(2026, 1, day); // Month is 0-indexed
    const isSunday = date.getDay() === 0; // Feb 8, 15, 22 are Sundays
    
    if (!isSunday) {
      dayNumber++;
    }
    
    deliveryDates.push({
      date: dateStr,
      day_number: isSunday ? null : dayNumber,
      is_sunday: isSunday,
      status: isSunday ? 'NA' : 'pending',
      marked_at: null,
      marked_by: null,
      email_sent: false
    });
  }
  
  return deliveryDates;
};

// Get February 2026 calendar info
app.get('/api/subscription/calendar/february-2026', (req, res) => {
  try {
    const calendar = getFebruary2026Calendar();
    const totalDeliveryDays = calendar.filter(d => !d.is_sunday).length;
    
    res.json({
      success: true,
      month: 'February',
      year: 2026,
      start_date: '2026-02-02',
      end_date: '2026-02-28',
      total_delivery_days: totalDeliveryDays,
      sundays: ['2026-02-08', '2026-02-15', '2026-02-22'],
      calendar: calendar
    });
  } catch (error) {
    console.error('Error generating calendar:', error);
    res.status(500).json({ success: false, message: 'Failed to generate calendar' });
  }
});

// BATCH: Mark ALL subscription orders as "Out for Delivery" for today
// This should be used by Admin/Partner to mark the entire batch at once
// SECURITY: CRITICAL - Protected - Only authenticated Partners/Admins can mark batch out for delivery
app.post('/api/subscription/batch/out-for-delivery', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { date, role, userName } = req.body;
    const deliveryDate = date || new Date().toISOString().split('T')[0];
    
    console.log('====== BATCH OUT FOR DELIVERY ======');
    console.log('Date:', deliveryDate);
    console.log('Role:', role);
    console.log('User:', userName);
    
    // Check if it's Sunday
    const dateObj = new Date(deliveryDate);
    if (dateObj.getDay() === 0) {
      return res.status(400).json({ success: false, message: 'Cannot mark delivery on Sunday' });
    }
    
    // Fetch ALL active subscription orders
    const { data: subscriptionOrders, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .in('status', ['placed', 'preparing', 'out_for_delivery']);

    if (fetchError) {
      console.error('Error fetching subscription orders:', fetchError);
      return res.status(500).json({ success: false, message: 'Failed to fetch subscription orders' });
    }

    if (!subscriptionOrders || subscriptionOrders.length === 0) {
      return res.status(404).json({ success: false, message: 'No active subscription orders found' });
    }

    console.log(`Found ${subscriptionOrders.length} subscription orders to update`);

    const results = {
      success: [],
      failed: [],
      emailsSent: 0
    };

    // Process each subscription order
    for (const order of subscriptionOrders) {
      try {
        // Parse delivery dates
        let deliveryDates = typeof order.delivery_dates === 'string' 
          ? JSON.parse(order.delivery_dates) 
          : order.delivery_dates || [];

        // Find the date entry
        const dateIndex = deliveryDates.findIndex(d => d.date === deliveryDate);
        
        if (dateIndex === -1) {
          results.failed.push({ orderId: order.id, reason: 'Date not in subscription period' });
          continue;
        }

        const currentDelivery = deliveryDates[dateIndex];
        
        if (currentDelivery.is_sunday) {
          results.failed.push({ orderId: order.id, reason: 'Sunday - no delivery' });
          continue;
        }

        if (currentDelivery.status === 'delivered') {
          results.failed.push({ orderId: order.id, reason: 'Already delivered' });
          continue;
        }

        if (currentDelivery.status === 'out_for_delivery') {
          // Already marked, but still count as success
          results.success.push({ orderId: order.id, status: 'already_marked' });
          continue;
        }

        // Update status to out_for_delivery
        deliveryDates[dateIndex] = {
          ...currentDelivery,
          status: 'out_for_delivery',
          marked_at: new Date().toISOString(),
          marked_by: role || 'admin',
          email_sent: true
        };

        // Update the order in database
        const { error: updateError } = await supabase
          .from('orders')
          .update({ 
            delivery_dates: JSON.stringify(deliveryDates),
            status: 'out_for_delivery',
            updated_at: new Date().toISOString()
          })
          .eq('id', order.id);

        if (updateError) {
          results.failed.push({ orderId: order.id, reason: 'Database update failed' });
          continue;
        }

        // Send email to customer
        const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        const packName = items.map(i => i.name).join(', ');
        const remainingDays = deliveryDates.filter(d => d.status === 'pending').length;
        const totalDays = deliveryDates.filter(d => !d.is_sunday).length;
        
        const emailData = {
          customer_name: order.customer_name,
          customer_email: order.customer_email,
          pack_name: packName,
          day_number: currentDelivery.day_number,
          total_days: totalDays,
          delivery_date: new Date(deliveryDate).toLocaleDateString('en-IN', { 
            weekday: 'long', 
            year: 'numeric', 
            month: 'long', 
            day: 'numeric' 
          }),
          remaining_days: remainingDays,
          marked_by: userName || role || 'Admin'
        };
        
        // Send email (non-blocking)
        sendSubscriptionEmail('subscriptionOutForDelivery', emailData).then(() => {
          console.log(`✅ Email sent to ${order.customer_email}`);
        }).catch(err => {
          console.error(`❌ Failed to send email to ${order.customer_email}:`, err.message);
        });

        results.success.push({ orderId: order.id, customerEmail: order.customer_email });
        results.emailsSent++;

      } catch (orderError) {
        console.error(`Error processing order ${order.id}:`, orderError);
        results.failed.push({ orderId: order.id, reason: orderError.message });
      }
    }

    console.log('====== BATCH COMPLETE ======');
    console.log(`Success: ${results.success.length}, Failed: ${results.failed.length}`);
    console.log(`Emails sent: ${results.emailsSent}`);
    console.log('============================');

    res.json({
      success: true,
      message: `Batch update complete. ${results.success.length} orders marked as out for delivery.`,
      date: deliveryDate,
      results: {
        totalOrders: subscriptionOrders.length,
        updated: results.success.length,
        failed: results.failed.length,
        emailsSent: results.emailsSent
      },
      details: results
    });

  } catch (error) {
    console.error('Error in batch out for delivery:', error);
    res.status(500).json({ success: false, message: 'Batch update failed', error: error.message });
  }
});

// BATCH: Mark ALL subscription orders as "Delivered" for a date
// SECURITY: CRITICAL - Protected - Only authenticated Partners/Admins can mark batch as delivered
app.post('/api/subscription/batch/delivered', authenticateToken, requireRole('partner', 'admin'), async (req, res) => {
  try {
    const { date, role, userName } = req.body;
    const deliveryDate = date || new Date().toISOString().split('T')[0];
    
    console.log('====== BATCH DELIVERED ======');
    console.log('Date:', deliveryDate);
    
    // Fetch ALL active subscription orders
    const { data: subscriptionOrders, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true);

    if (fetchError || !subscriptionOrders) {
      return res.status(500).json({ success: false, message: 'Failed to fetch subscription orders' });
    }

    const results = { success: [], failed: [], emailsSent: 0 };

    for (const order of subscriptionOrders) {
      try {
        let deliveryDates = typeof order.delivery_dates === 'string' 
          ? JSON.parse(order.delivery_dates) 
          : order.delivery_dates || [];

        const dateIndex = deliveryDates.findIndex(d => d.date === deliveryDate);
        
        if (dateIndex === -1 || deliveryDates[dateIndex].is_sunday) {
          results.failed.push({ orderId: order.id, reason: 'Invalid date or Sunday' });
          continue;
        }

        if (deliveryDates[dateIndex].status === 'delivered') {
          results.success.push({ orderId: order.id, status: 'already_delivered' });
          continue;
        }

        // Update status
        deliveryDates[dateIndex] = {
          ...deliveryDates[dateIndex],
          status: 'delivered',
          delivered_at: new Date().toISOString(),
          marked_by: role || 'admin'
        };

        // Check if all deliveries are complete
        const allDelivered = deliveryDates.filter(d => !d.is_sunday).every(d => d.status === 'delivered');

        await supabase
          .from('orders')
          .update({ 
            delivery_dates: JSON.stringify(deliveryDates),
            status: allDelivered ? 'delivered' : 'out_for_delivery',
            updated_at: new Date().toISOString()
          })
          .eq('id', order.id);

        // Send delivered email
        const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        const packName = items.map(i => i.name).join(', ');
        const deliveredCount = deliveryDates.filter(d => d.status === 'delivered').length;
        const totalDays = deliveryDates.filter(d => !d.is_sunday).length;
        
        sendSubscriptionEmail('subscriptionDelivered', {
          customer_name: order.customer_name,
          customer_email: order.customer_email,
          pack_name: packName,
          day_number: deliveryDates[dateIndex].day_number,
          total_days: totalDays,
          delivery_date: new Date(deliveryDate).toLocaleDateString('en-IN', { 
            weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
          }),
          remaining_days: totalDays - deliveredCount,
          all_delivered: allDelivered
        }).catch(err => console.error('Email error:', err));

        results.success.push({ orderId: order.id });
        results.emailsSent++;

      } catch (err) {
        results.failed.push({ orderId: order.id, reason: err.message });
      }
    }

    // After all deliveries are marked, send next day notifications
    console.log('====== SENDING NEXT DAY NOTIFICATIONS AFTER BATCH DELIVERY ======');
    
    // Calculate next delivery day
    let nextDate = new Date(deliveryDate);
    do {
      nextDate.setDate(nextDate.getDate() + 1);
    } while (nextDate.getDay() === 0); // Skip Sunday
    
    const nextDateStr = nextDate.toISOString().split('T')[0];
    
    // Check if next date is within subscription period
    if (nextDateStr >= '2026-02-02' && nextDateStr <= '2026-02-28') {
      const customerList = [];
      let nextDayNumber = null;
      
      // Send next day reminder to all customers
      for (const order of subscriptionOrders) {
        try {
          const deliveryDates = typeof order.delivery_dates === 'string' 
            ? JSON.parse(order.delivery_dates) 
            : order.delivery_dates || [];
          
          const todayDelivery = deliveryDates.find(d => d.date === deliveryDate);
          const nextDelivery = deliveryDates.find(d => d.date === nextDateStr);
          
          if (!nextDelivery || nextDelivery.is_sunday) continue;
          
          nextDayNumber = nextDelivery.day_number;
          
          const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
          const packName = items.map(i => i.name).join(', ');
          const deliveredDays = deliveryDates.filter(d => d.status === 'delivered').length;
          const totalDays = deliveryDates.filter(d => !d.is_sunday).length;
          
          customerList.push({
            name: order.customer_name,
            phone: order.customer_phone,
            email: order.customer_email,
            college: order.customer_college
          });
          
          // Send next day reminder email to customer
          const emailData = {
            customer_name: order.customer_name,
            customer_email: order.customer_email,
            pack_name: packName,
            today_day_number: todayDelivery?.day_number || 1,
            next_day_number: nextDelivery.day_number,
            next_delivery_date: nextDate.toLocaleDateString('en-IN', { 
              weekday: 'long', 
              year: 'numeric', 
              month: 'long', 
              day: 'numeric' 
            }),
            delivered_days: deliveredDays,
            total_days: totalDays,
            remaining_days: totalDays - deliveredDays
          };
          
          const template = emailTemplates.nextDayReminder.customer(emailData);
          transporter.sendMail({
            from: process.env.EMAIL_USER,
            to: order.customer_email,
            subject: template.subject,
            html: template.html
          }).catch(err => console.error(`Failed to send next day email to ${order.customer_email}:`, err.message));
          
        } catch (err) {
          console.error(`Error processing next day notification:`, err.message);
        }
      }
      
      // Send summary to admin and partner
      if (customerList.length > 0) {
        const summaryData = {
          today_day_number: subscriptionOrders[0]?.delivery_dates?.find(d => d.date === deliveryDate)?.day_number || 1,
          next_day_number: nextDayNumber,
          next_delivery_date: nextDate.toLocaleDateString('en-IN', { 
            weekday: 'long', 
            year: 'numeric', 
            month: 'long', 
            day: 'numeric' 
          }),
          total_customers: customerList.length,
          delivered_today: results.success.length,
          customer_list: customerList
        };
        
        // Send to admin
        const adminTemplate = emailTemplates.nextDayReminder.admin(summaryData);
        transporter.sendMail({
          from: process.env.EMAIL_USER,
          to: process.env.ADMIN_EMAIL || process.env.EMAIL_USER,
          subject: adminTemplate.subject,
          html: adminTemplate.html
        }).catch(err => console.error('Admin next day email failed:', err));
        
        // Send to partner
        if (process.env.PARTNER_EMAIL) {
          const partnerTemplate = emailTemplates.nextDayReminder.partner(summaryData);
          transporter.sendMail({
            from: process.env.EMAIL_USER,
            to: process.env.PARTNER_EMAIL,
            subject: partnerTemplate.subject,
            html: partnerTemplate.html
          }).catch(err => console.error('Partner next day email failed:', err));
        }
        
        console.log(`✅ Next day notifications sent: ${customerList.length} customers, Day ${nextDayNumber}`);
      }
    }

    res.json({
      success: true,
      message: `Batch delivered: ${results.success.length} orders updated. Next day notifications sent.`,
      results,
      nextDayNotifications: {
        date: nextDateStr,
        notified: true
      }
    });

  } catch (error) {
    console.error('Batch delivered error:', error);
    res.status(500).json({ success: false, message: 'Batch update failed' });
  }
});

// Get today's delivery status for admin/partner dashboard
// SECURITY: Protected - Only authenticated Admin/Partner can view today's status
app.get('/api/subscription/batch/today-status', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const isSunday = new Date().getDay() === 0;
    
    if (isSunday) {
      return res.json({
        success: true,
        date: today,
        isSunday: true,
        message: 'No deliveries on Sunday',
        stats: { total: 0, pending: 0, outForDelivery: 0, delivered: 0 }
      });
    }

    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true);

    if (error) throw error;

    let stats = { total: 0, pending: 0, outForDelivery: 0, delivered: 0 };
    const customers = [];

    orders.forEach(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      
      const todayDelivery = deliveryDates.find(d => d.date === today);
      
      if (todayDelivery && !todayDelivery.is_sunday) {
        stats.total++;
        if (todayDelivery.status === 'pending') stats.pending++;
        else if (todayDelivery.status === 'out_for_delivery') stats.outForDelivery++;
        else if (todayDelivery.status === 'delivered') stats.delivered++;

        customers.push({
          orderId: order.id,
          customerName: order.customer_name,
          customerCollege: order.customer_college,
          status: todayDelivery.status,
          dayNumber: todayDelivery.day_number
        });
      }
    });

    res.json({
      success: true,
      date: today,
      isSunday: false,
      stats,
      customers
    });

  } catch (error) {
    console.error('Error fetching today status:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch status' });
  }
});

// ============================================
// FEBRUARY 2026 CALENDAR API WITH CUSTOMERS
// Shows complete calendar with all subscription customers
// ============================================

// Get February 2026 calendar with all subscription customers for Admin/Partner
// SECURITY: Protected - Only authenticated Admin/Partner can view calendar
app.get('/api/subscription/february-2026/calendar', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    // Fetch ALL active subscription orders
    const { data: subscriptionOrders, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true);

    if (fetchError) {
      console.error('Error fetching subscriptions:', fetchError);
      return res.status(500).json({ success: false, message: 'Failed to fetch subscriptions' });
    }

    // Generate February 2026 calendar
    const calendar = [];
    let dayNumber = 0;
    
    // February 2026: Feb 2 (Monday) to Feb 28 (Saturday)
    for (let day = 2; day <= 28; day++) {
      const dateStr = `2026-02-${day.toString().padStart(2, '0')}`;
      const dateObj = new Date(2026, 1, day);
      const isSunday = dateObj.getDay() === 0;
      
      if (!isSunday) {
        dayNumber++;
      }
      
      // Get customers for this date
      const dayCustomers = [];
      let pending = 0, outForDelivery = 0, delivered = 0;
      
      subscriptionOrders.forEach(order => {
        const deliveryDates = typeof order.delivery_dates === 'string' 
          ? JSON.parse(order.delivery_dates) 
          : order.delivery_dates || [];
        
        const dayDelivery = deliveryDates.find(d => d.date === dateStr);
        
        if (dayDelivery && !dayDelivery.is_sunday) {
          const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
          dayCustomers.push({
            orderId: order.id,
            customerName: order.customer_name,
            customerPhone: order.customer_phone,
            customerEmail: order.customer_email,
            customerCollege: order.customer_college,
            packName: items.map(i => i.name).join(', '),
            status: dayDelivery.status,
            dayNumber: dayDelivery.day_number
          });
          
          if (dayDelivery.status === 'pending') pending++;
          else if (dayDelivery.status === 'out_for_delivery') outForDelivery++;
          else if (dayDelivery.status === 'delivered') delivered++;
        }
      });
      
      calendar.push({
        date: dateStr,
        dayOfMonth: day,
        dayOfWeek: dateObj.toLocaleDateString('en-US', { weekday: 'short' }),
        isSunday: isSunday,
        dayNumber: isSunday ? null : dayNumber,
        totalCustomers: dayCustomers.length,
        stats: { pending, outForDelivery, delivered },
        customers: dayCustomers
      });
    }
    
    // Calculate overall stats
    const totalDeliveryDays = calendar.filter(d => !d.isSunday).length;
    const totalCustomers = subscriptionOrders.length;
    
    res.json({
      success: true,
      month: 'February',
      year: 2026,
      startDate: '2026-02-02',
      endDate: '2026-02-28',
      totalDeliveryDays: totalDeliveryDays,
      totalSubscriptionCustomers: totalCustomers,
      sundays: ['2026-02-08', '2026-02-15', '2026-02-22'],
      calendar: calendar
    });
    
  } catch (error) {
    console.error('Error fetching February calendar:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch calendar' });
  }
});

// Send next day delivery notifications after today's deliveries are complete
// SECURITY: Protected - Only authenticated Admin/Partner can trigger notifications
app.post('/api/subscription/notify-next-day', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    const { todayDate, role, userName } = req.body;
    const today = todayDate || new Date().toISOString().split('T')[0];
    
    console.log('====== SENDING NEXT DAY NOTIFICATIONS ======');
    console.log('Today:', today);
    
    // Calculate next delivery day (skip Sundays)
    let nextDate = new Date(today);
    do {
      nextDate.setDate(nextDate.getDate() + 1);
    } while (nextDate.getDay() === 0); // Skip Sunday
    
    const nextDateStr = nextDate.toISOString().split('T')[0];
    
    // Check if next date is within February 2026
    if (nextDateStr < '2026-02-02' || nextDateStr > '2026-02-28') {
      return res.json({ 
        success: true, 
        message: 'Next date is outside subscription period',
        nextDate: nextDateStr
      });
    }
    
    // Fetch ALL subscription orders
    const { data: subscriptionOrders, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true);

    if (fetchError || !subscriptionOrders) {
      return res.status(500).json({ success: false, message: 'Failed to fetch subscription orders' });
    }
    
    const customerList = [];
    const emailResults = { sent: 0, failed: 0 };
    
    // Process each order and send next day reminder
    for (const order of subscriptionOrders) {
      try {
        const deliveryDates = typeof order.delivery_dates === 'string' 
          ? JSON.parse(order.delivery_dates) 
          : order.delivery_dates || [];
        
        const todayDelivery = deliveryDates.find(d => d.date === today);
        const nextDelivery = deliveryDates.find(d => d.date === nextDateStr);
        
        if (!nextDelivery || nextDelivery.is_sunday) continue;
        
        const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        const packName = items.map(i => i.name).join(', ');
        const deliveredDays = deliveryDates.filter(d => d.status === 'delivered').length;
        const totalDays = deliveryDates.filter(d => !d.is_sunday).length;
        
        customerList.push({
          name: order.customer_name,
          phone: order.customer_phone,
          email: order.customer_email,
          college: order.customer_college,
          packName: packName
        });
        
        // Send email to customer about next day delivery
        const emailData = {
          customer_name: order.customer_name,
          customer_email: order.customer_email,
          pack_name: packName,
          today_day_number: todayDelivery?.day_number || 1,
          next_day_number: nextDelivery.day_number,
          next_delivery_date: nextDate.toLocaleDateString('en-IN', { 
            weekday: 'long', 
            year: 'numeric', 
            month: 'long', 
            day: 'numeric' 
          }),
          delivered_days: deliveredDays,
          total_days: totalDays,
          remaining_days: totalDays - deliveredDays
        };
        
        // Send to customer
        const template = emailTemplates.nextDayReminder.customer(emailData);
        await transporter.sendMail({
          from: process.env.EMAIL_USER,
          to: order.customer_email,
          subject: template.subject,
          html: template.html
        });
        
        emailResults.sent++;
        console.log(`✅ Next day reminder sent to ${order.customer_email}`);
        
      } catch (err) {
        console.error(`❌ Failed to send to ${order.customer_email}:`, err.message);
        emailResults.failed++;
      }
    }
    
    // Send summary to admin and partner
    if (customerList.length > 0) {
      const todayDeliveryInfo = subscriptionOrders[0]?.delivery_dates?.find(d => d.date === today);
      const nextDeliveryInfo = subscriptionOrders[0]?.delivery_dates?.find(d => d.date === nextDateStr);
      
      const summaryData = {
        today_day_number: todayDeliveryInfo?.day_number || 1,
        next_day_number: nextDeliveryInfo?.day_number || 2,
        next_delivery_date: nextDate.toLocaleDateString('en-IN', { 
          weekday: 'long', 
          year: 'numeric', 
          month: 'long', 
          day: 'numeric' 
        }),
        total_customers: customerList.length,
        delivered_today: subscriptionOrders.length,
        customer_list: customerList
      };
      
      // Send to admin
      const adminTemplate = emailTemplates.nextDayReminder.admin(summaryData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: process.env.ADMIN_EMAIL || process.env.EMAIL_USER,
        subject: adminTemplate.subject,
        html: adminTemplate.html
      }).catch(err => console.error('Admin email failed:', err));
      
      // Send to partner
      if (process.env.PARTNER_EMAIL) {
        const partnerTemplate = emailTemplates.nextDayReminder.partner(summaryData);
        await transporter.sendMail({
          from: process.env.EMAIL_USER,
          to: process.env.PARTNER_EMAIL,
          subject: partnerTemplate.subject,
          html: partnerTemplate.html
        }).catch(err => console.error('Partner email failed:', err));
      }
    }
    
    console.log('====== NEXT DAY NOTIFICATIONS COMPLETE ======');
    console.log(`Sent: ${emailResults.sent}, Failed: ${emailResults.failed}`);
    
    res.json({
      success: true,
      message: `Next day notifications sent to ${emailResults.sent} customers`,
      nextDate: nextDateStr,
      results: emailResults,
      customersNotified: customerList.length
    });
    
  } catch (error) {
    console.error('Error sending next day notifications:', error);
    res.status(500).json({ success: false, message: 'Failed to send notifications' });
  }
});

// Get next day deliveries for Admin/Partner dashboard
// SECURITY: Protected - Only authenticated Admin/Partner can view next day deliveries
app.get('/api/subscription/next-day-deliveries', authenticateToken, requireRole('admin', 'partner'), async (req, res) => {
  try {
    const today = new Date();
    let nextDate = new Date(today);
    
    // Find next delivery day (skip Sundays)
    do {
      nextDate.setDate(nextDate.getDate() + 1);
    } while (nextDate.getDay() === 0);
    
    const nextDateStr = nextDate.toISOString().split('T')[0];
    
    // Check if within subscription period
    if (nextDateStr < '2026-02-02' || nextDateStr > '2026-02-28') {
      return res.json({
        success: true,
        date: nextDateStr,
        isWithinPeriod: false,
        message: 'Next date is outside subscription period',
        deliveries: []
      });
    }
    
    // Fetch ALL subscription orders
    const { data: subscriptionOrders, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true);

    if (fetchError) {
      return res.status(500).json({ success: false, message: 'Failed to fetch orders' });
    }
    
    const deliveries = [];
    
    subscriptionOrders.forEach(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      
      const nextDelivery = deliveryDates.find(d => d.date === nextDateStr);
      
      if (nextDelivery && !nextDelivery.is_sunday) {
        const items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        const deliveredCount = deliveryDates.filter(d => d.status === 'delivered').length;
        const totalDays = deliveryDates.filter(d => !d.is_sunday).length;
        
        deliveries.push({
          orderId: order.id,
          customerName: order.customer_name,
          customerPhone: order.customer_phone,
          customerEmail: order.customer_email,
          customerCollege: order.customer_college,
          items: items,
          packName: items.map(i => i.name).join(', '),
          dayNumber: nextDelivery.day_number,
          status: nextDelivery.status,
          deliveredSoFar: deliveredCount,
          totalDays: totalDays
        });
      }
    });
    
    res.json({
      success: true,
      date: nextDateStr,
      formattedDate: nextDate.toLocaleDateString('en-IN', { 
        weekday: 'long', 
        year: 'numeric', 
        month: 'long', 
        day: 'numeric' 
      }),
      isWithinPeriod: true,
      totalDeliveries: deliveries.length,
      deliveries: deliveries
    });
    
  } catch (error) {
    console.error('Error fetching next day deliveries:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'OK', message: 'Server is running' });
});

// Root route - helps verify backend is accessible
app.get('/', (req, res) => {
  res.json({ 
    status: 'OK', 
    message: 'NIVA Backend API is running',
    version: '1.0.0',
    endpoints: {
      health: '/health',
      customers: '/api/customers/:id',
      orders: '/api/customer/order'
    }
  });
});

// Handle 404 - Return JSON instead of HTML for API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({ 
    success: false, 
    error: 'API endpoint not found',
    path: req.originalUrl 
  });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

// ─── Vercel serverless export ───────────────────────────────────────────
// Required for @vercel/node builder to route requests to Express
module.exports = app;
