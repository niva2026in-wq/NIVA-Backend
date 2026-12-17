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
 * JWT Verification Strategy (by token header `alg`):
 *   1. Asymmetric (ES256 / RS256) → verify the signature against the project's
 *      PUBLIC JWKS keys, fetched from
 *        ${SUPABASE_URL}/auth/v1/.well-known/jwks.json
 *      and cached in-process. This is what current Supabase projects issue:
 *      user access tokens are signed with rotating asymmetric "JWT signing
 *      keys". No shared secret is involved — verification uses the public key
 *      matching the token's `kid`.
 *   2. HS256 (legacy shared secret) → verify locally with SUPABASE_JWT_SECRET.
 *      Supabase's anon/service API keys and pre-migration access tokens use
 *      this. Kept as a fallback so older tokens keep working.
 *        • If SUPABASE_JWT_SECRET is unset AND running on Vercel → FAIL CLOSED.
 *        • Local dev (no VERCEL env) may decode-only with a loud warning so the
 *          dev workflow is not blocked.
 *
 * Accepting an unverified token is NOT safe: TLS authenticates the channel, not
 * the bearer token the client chose to send. Without signature verification an
 * attacker can forge any JWT (arbitrary `sub` + `role`), bypassing auth and
 * every ownership/role check. Authorization roles are therefore read from
 * app_metadata only (service-role-set), never user_metadata (user-writable).
 *
 * Environment:
 *   SUPABASE_URL          (required) — used to locate the JWKS endpoint.
 *   SUPABASE_JWT_SECRET   (optional) — only needed to accept legacy HS256
 *                                      tokens; asymmetric tokens do not use it.
 */

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { getSupabase } = require('../lib/supabase');

// ─── JWKS (asymmetric public key) cache ─────────────────────────────────────
// Supabase rotates its signing keys; we fetch the public JWK set once and cache
// the imported KeyObjects by `kid`. Refetched on TTL expiry or on an unknown
// `kid` (key rotation), with a throttle so forged/unknown kids can't make us
// hammer the JWKS endpoint.
const JWKS_TTL_MS = 10 * 60 * 1000;      // treat cached keys as fresh for 10 min
const JWKS_MIN_REFETCH_MS = 30 * 1000;   // min gap between forced refetches
const JWKS_FETCH_TIMEOUT_MS = 5000;      // don't let a hung fetch stall auth

let _jwksCache = { keys: new Map(), fetchedAt: 0 };
let _jwksInflight = null;
let _lastFetchAttempt = 0;

function jwksUrl() {
  const base = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}/auth/v1/.well-known/jwks.json` : null;
}

async function fetchJwks() {
  const url = jwksUrl();
  if (!url) throw new Error('SUPABASE_URL is not set — cannot fetch JWKS');
  if (typeof fetch !== 'function') throw new Error('global fetch unavailable in this runtime');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) throw new Error(`JWKS fetch failed: HTTP ${resp.status}`);
    const json = await resp.json();

    const keys = new Map();
    for (const jwk of json.keys || []) {
      if (!jwk.kid) continue;
      try {
        const keyObject = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        keys.set(jwk.kid, { keyObject, alg: jwk.alg || null });
      } catch (e) {
        // Skip any key we cannot import rather than failing the whole set.
        console.warn(`[auth] skipping unimportable JWKS key kid=${jwk.kid}: ${e.message}`);
      }
    }

    _jwksCache = { keys, fetchedAt: Date.now() };
    return _jwksCache;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the signing key for a given `kid`, (re)fetching the JWKS when needed.
 * Returns { keyObject, alg } or undefined if no such key is available.
 */
async function getSigningKey(kid) {
  const now = Date.now();
  const cacheExpired = now - _jwksCache.fetchedAt >= JWKS_TTL_MS;
  const have = _jwksCache.keys.has(kid);

  if (have && !cacheExpired) return _jwksCache.keys.get(kid);

  // Need to (re)fetch: cache is stale OR we don't recognize this kid.
  const throttled = now - _lastFetchAttempt < JWKS_MIN_REFETCH_MS;
  if (!_jwksInflight && (cacheExpired || !throttled)) {
    _lastFetchAttempt = now;
    _jwksInflight = fetchJwks()
      .catch((e) => { console.error('[auth] JWKS fetch error:', e.message); })
      .finally(() => { _jwksInflight = null; });
  }
  if (_jwksInflight) await _jwksInflight;

  return _jwksCache.keys.get(kid);
}

// ─── Claim → user shaping ───────────────────────────────────────────────────
// Supabase auth JWTs carry user_metadata and app_metadata as top-level claims.
function claimsToUser(payload) {
  return {
    id:            payload.sub,
    email:         payload.email         || null,
    phone:         payload.phone         || null,
    role:          payload.role          || null,
    aud:           payload.aud           || null,
    user_metadata: payload.user_metadata || {},
    app_metadata:  payload.app_metadata  || {},
  };
}

/**
 * Verify an asymmetric (ES256/RS256) Supabase access token against the public
 * JWKS keys. Returns { user, error } matching supabase.auth.getUser()'s shape.
 *
 * The verification algorithm is pinned to the JWK's own `alg` (never the
 * attacker-controlled token header) to prevent algorithm-confusion attacks.
 */
async function verifyWithJwks(token, header) {
  try {
    const kid = header && header.kid;
    if (!kid) {
      return { user: null, error: new Error('Token has no kid; cannot verify via JWKS') };
    }

    const signing = await getSigningKey(kid);
    if (!signing) {
      return { user: null, error: new Error('No matching JWKS public key for token kid') };
    }

    const algorithms = signing.alg ? [signing.alg] : ['ES256', 'RS256'];
    const payload = jwt.verify(token, signing.keyObject, { algorithms });
    return { user: claimsToUser(payload), error: null };
  } catch (err) {
    return { user: null, error: err };
  }
}

/**
 * Decode / verify a legacy HS256 Supabase JWT locally without a network call.
 *
 * If SUPABASE_JWT_SECRET is set: verifies the HS256 signature.
 * Otherwise: FAIL CLOSED on Vercel; local dev decodes-only (expiry still
 * enforced) with a loud warning.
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
      // SECURITY: no signature secret configured. Decoding a bearer token
      // without verifying its signature lets an attacker forge any JWT
      // (arbitrary `sub` + `role`), which is a complete auth/authorization
      // bypass. TLS does NOT protect against this — it authenticates the
      // channel, not the token the client chose to send.
      //
      // FAIL CLOSED on the deployed backend (Vercel): refuse every token until
      // SUPABASE_JWT_SECRET is set. Local dev (no VERCEL env) may fall back to
      // decode-only so the dev workflow is not blocked, but logs a loud warning.
      if (process.env.VERCEL) {
        return {
          user: null,
          error: new Error('SUPABASE_JWT_SECRET is not configured — refusing to accept an unverified token'),
        };
      }
      if (!decodeSupabaseJwt._warned) {
        decodeSupabaseJwt._warned = true;
        console.warn(
          '[auth] SUPABASE_JWT_SECRET is NOT set — HS256 JWTs are decoded WITHOUT signature verification. ' +
          'This is insecure and only tolerated in local dev. Set SUPABASE_JWT_SECRET before deploying.'
        );
      }
      payload = jwt.decode(token, { complete: false });
      if (!payload) return { user: null, error: new Error('Malformed JWT') };

      // Manually enforce expiry
      const now = Math.floor(Date.now() / 1000);
      if (payload.exp && payload.exp < now) {
        return { user: null, error: new Error('JWT expired') };
      }
    }

    return { user: claimsToUser(payload), error: null };
  } catch (err) {
    return { user: null, error: err };
  }
}

/**
 * Finalize authentication: reject on error, otherwise attach req.user /
 * req.userRole and continue. Shared by the sync (HS256) and async (JWKS) paths.
 */
function finishAuth(req, res, next, user, error) {
  if (error || !user || !user.id) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized',
      message: 'Invalid or expired token'
    });
  }

  // Attach verified user to request object
  req.user = user;

  // SECURITY: authorization role comes from app_metadata ONLY. user_metadata
  // (raw_user_meta_data) is writable by the user themselves via
  // supabase.auth.updateUser({ data: { role: 'admin' } }), so trusting it for
  // authorization is a privilege-escalation path. app_metadata can only be
  // set by the service role (our admin tools), so it is the safe source.
  req.userRole = user.app_metadata?.role || null;

  return next();
}

/**
 * CRITICAL: Authentication Middleware
 * Verifies Supabase JWT tokens from Authorization header.
 * DENY-BY-DEFAULT: All requests without valid tokens are rejected.
 *
 * Verification strategy is chosen from the token header `alg`:
 *   • HS256 (legacy / API keys)      → local verification, fully synchronous.
 *   • ES256 / RS256 (current tokens) → JWKS public-key verification (async).
 * The HS256 path stays synchronous so it never defers req.user assignment.
 *
 * Sets:
 *   req.user     — the verified Supabase user object
 *   req.userRole — role extracted from app_metadata.role
 */
const authenticateToken = (req, res, next) => {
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

    const decoded = jwt.decode(token, { complete: true });
    const alg = decoded && decoded.header && decoded.header.alg;

    // Asymmetric tokens (current Supabase default) → verify against JWKS.
    if (alg && alg !== 'HS256') {
      return verifyWithJwks(token, decoded.header)
        .then(({ user, error }) => finishAuth(req, res, next, user, error))
        .catch((error) => {
          console.error('Authentication error:', error);
          return res.status(401).json({
            success: false,
            error: 'Unauthorized',
            message: 'Authentication failed'
          });
        });
    }

    // HS256 or unparseable → local verification (synchronous).
    const { user, error } = decodeSupabaseJwt(token);
    return finishAuth(req, res, next, user, error);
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

    const supabase = getSupabase();

    // 1. PREFER the restaurant the owner actually authenticated AS. The login
    //    flow records the selected restaurant in the JWT (app_metadata /
    //    user_metadata .restaurantId). This is authoritative for multi-outlet
    //    owners whose single owner_phone maps to SEVERAL restaurants — the old
    //    `.eq('owner_phone', phone).single()` lookup hard-errored on that case
    //    (PGRST116: multiple rows) and returned 403 for EVERY protected call,
    //    so orders arrived over realtime and the siren rang but GET /orders and
    //    the accept call failed and the order never updated. (Vilasa Cafe.)
    //
    //    We still verify the token's restaurant genuinely belongs to this
    //    owner_phone, so a stale or tampered token can never select a foreign
    //    restaurant — ownership is never weakened.
    const claimedId =
      req.user.app_metadata?.restaurantId || req.user.user_metadata?.restaurantId || null;
    if (claimedId) {
      const { data: claimed } = await supabase
        .from('restaurants')
        .select('id, owner_phone')
        .eq('id', claimedId)
        .maybeSingle();
      if (claimed && claimed.owner_phone === phone) {
        req.restaurantId = claimed.id;
        return next();
      }
    }

    // 2. FALLBACK — resolve by owner_phone WITHOUT .single(), so a duplicated
    //    owner_phone degrades gracefully (pick the oldest, stable match) instead
    //    of 403-ing the whole account.
    const { data: matches, error } = await supabase
      .from('restaurants')
      .select('id, created_at')
      .eq('owner_phone', phone)
      .order('created_at', { ascending: true });

    if (error || !matches || matches.length === 0) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'No restaurant linked to this account'
      });
    }

    if (matches.length > 1) {
      console.warn(
        `[extractRestaurantId] owner_phone ${phone} maps to ${matches.length} restaurants and the token carried no valid restaurantId; defaulting to the oldest (${matches[0].id}). Re-login will pin the selected outlet.`
      );
    }

    req.restaurantId = matches[0].id;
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
  extractRestaurantId,
  // Exported for unit testing + the verify-jwt-secret script. Not used elsewhere.
  decodeSupabaseJwt,
  verifyWithJwks,
};
