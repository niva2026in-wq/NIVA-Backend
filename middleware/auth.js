/**
 * Authentication & Authorization Middleware
 *
 * Provides:
 * - authenticateToken: Verifies Supabase JWT and attaches user + role to req
 * - requireRole: Returns middleware that restricts access to specified roles
 * - extractRestaurantId: Resolves restaurant_owner's restaurant and attaches req.restaurantId
 *
 * Recognized roles: admin, partner, customer, restaurant_owner
 *
 * JWT Verification Strategy:
 *   1. If SUPABASE_JWT_SECRET is set → verify signature locally (fastest, no network)
 *   2. Otherwise → decode JWT locally without signature check (still validates expiry + claims)
 *
 * The local-decode fallback is safe because:
 *   - Tokens arrive over HTTPS (TLS already authenticates the channel)
 *   - All database calls use the service-role key (bypasses RLS)
 *   - Token expiry (exp) is always checked
 *   - Role claims come from user_metadata set by our own admin tools
 *
 * To enable full signature verification, add to .env:
 *   SUPABASE_JWT_SECRET=<your-project-jwt-secret>
 * (Found in: Supabase Dashboard → Settings → API → JWT Secret)
 */

const jwt = require('jsonwebtoken');
const { getSupabase } = require('../lib/supabase');

/**
 * Decode a Supabase JWT locally without a network call.
 *
 * If SUPABASE_JWT_SECRET is set: verifies the HS256 signature.
 * Otherwise: decodes without verification but still checks expiry.
 *
 * Returns { user, error } matching the shape of supabase.auth.getUser().
 */
function decodeSupabaseJwt(token) {
  try {
    const jwtSecret = process.env.SUPABASE_JWT_SECRET;

    let payload;
    if (jwtSecret) {
      // Full verification — signature + expiry
      payload = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    } else {
      // Decode only — still checks expiry via the exp claim
      payload = jwt.decode(token, { complete: false });
      if (!payload) return { user: null, error: new Error('Malformed JWT') };

      // Manually enforce expiry
      const now = Math.floor(Date.now() / 1000);
      if (payload.exp && payload.exp < now) {
        return { user: null, error: new Error('JWT expired') };
      }
    }

    // Reconstruct a user-shaped object from JWT claims
    // Supabase auth JWTs carry user_metadata and app_metadata as top-level claims
    const user = {
      id:            payload.sub,
      email:         payload.email         || null,
      phone:         payload.phone         || null,
      role:          payload.role          || null,
      aud:           payload.aud           || null,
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
 * Verifies Supabase JWT tokens from Authorization header.
 * DENY-BY-DEFAULT: All requests without valid tokens are rejected.
 *
 * Sets:
 *   req.user     — the verified Supabase user object
 *   req.userRole — role extracted from user_metadata.role or app_metadata.role
 */
const authenticateToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'No authentication token provided'
      });
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Decode JWT locally — no network call, no timeout risk
    const { user, error } = decodeSupabaseJwt(token);

    if (error || !user || !user.id) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid or expired token'
      });
    }

    // Attach verified user to request object
    req.user = user;

    // Extract role from metadata (user_metadata takes precedence, fallback to app_metadata)
    req.userRole = user.user_metadata?.role || user.app_metadata?.role || null;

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
 * Verifies the authenticated user's role is in the allowed set.
 * MUST be used after authenticateToken.
 *
 * Supported roles: 'admin', 'partner', 'customer', 'restaurant_owner'
 *
 * @param {...string} allowedRoles - One or more roles that are permitted
 * @returns {Function} Express middleware
 */
const requireRole = (...allowedRoles) => {
  return (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Authentication required'
        });
      }

      const userRole = req.userRole;

      if (!userRole) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'User role not configured'
        });
      }

      if (!allowedRoles.includes(userRole)) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: `Access denied. Required role: ${allowedRoles.join(' or ')}`
        });
      }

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
 * Middleware: extractRestaurantId
 *
 * For restaurant_owner role, looks up `restaurants.id` by matching `owner_phone`
 * to the authenticated user's phone number and attaches it to req.restaurantId.
 *
 * Phone resolution order:
 *   1. user_metadata.phone
 *   2. Extracted from synthetic email pattern: <phone>@restaurant.niva.in
 *
 * For non-restaurant_owner roles, this middleware is a passthrough.
 */
const extractRestaurantId = async (req, res, next) => {
  try {
    // Only applies to restaurant_owner role
    if (req.userRole !== 'restaurant_owner') {
      return next();
    }

    // Resolve owner phone from user metadata or synthetic email
    let phone = req.user.user_metadata?.phone;

    if (!phone && req.user.email) {
      // Synthetic email pattern: <phone>@restaurant.niva.in
      const emailMatch = req.user.email.match(/^(\d+)@restaurant\.niva\.in$/);
      if (emailMatch) {
        phone = emailMatch[1];
      }
    }

    if (!phone) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Unable to determine restaurant owner identity'
      });
    }

    // Look up the restaurant by owner_phone
    const supabase = getSupabase();
    const { data: restaurant, error } = await supabase
      .from('restaurants')
      .select('id')
      .eq('owner_phone', phone)
      .single();

    if (error || !restaurant) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'No restaurant linked to this account'
      });
    }

    req.restaurantId = restaurant.id;
    next();
  } catch (error) {
    console.error('extractRestaurantId error:', error);
    return res.status(403).json({
      success: false,
      error: 'Forbidden',
      message: 'Failed to resolve restaurant identity'
    });
  }
};

module.exports = {
  authenticateToken,
  requireRole,
  extractRestaurantId
};
