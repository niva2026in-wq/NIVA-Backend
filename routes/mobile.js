/**
 * Mobile API Router — NIVA Mobile Apps
 * Mounted at: /api/mobile
 *
 * Endpoints:
 *   POST   /register-token            — register a device FCM token (restaurant/partner)
 *   DELETE /unregister-token          — deactivate a device token on logout (restaurant/partner)
 *   POST   /register-customer-token   — register an Expo push token for customer app
 *   DELETE /unregister-customer-token — deactivate a customer push token on logout
 *   GET    /app-version               — check current app version for update prompts
 *
 * Restaurant/partner token endpoints require restaurant_owner or partner role.
 * Customer token endpoints require any authenticated user (Supabase JWT).
 * The backend validates ownership and associates tokens with the correct account.
 */

const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

// Latest published app versions — bump `currentVersion` when releasing a new
// APK, and `minVersion` only when you want to FORCE older clients to update.
//
// The update flags are NOT stored here — they are computed per-request by
// comparing against the version the client actually has installed (see below).
// This is what makes the "Update available" banner disappear once the user has
// installed the latest APK, instead of nagging forever.
const APP_VERSIONS = {
  restaurant: {
    currentVersion: '1.0.3',
    minVersion:     '1.0.0',
    downloadUrl:    'https://www.niva2026.in/download/NIVA-Restaurant.apk',
  },
  partner: {
    currentVersion: '1.0.1',
    minVersion:     '1.0.0',
    downloadUrl:    'https://www.niva2026.in/download/NIVA-Partner.apk',
  },
};

/**
 * Compare two dotted version strings (e.g. "1.0.10" vs "1.0.2").
 * Returns -1 if a < b, 0 if equal, 1 if a > b. Missing/garbage segments
 * are treated as 0 so "1.0" == "1.0.0".
 */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

// ─── GET /api/mobile/app-version ─────────────────────────────────────────────
/**
 * Public endpoint — no auth required.
 * Query: ?app=restaurant|partner &version=<installed versionName, e.g. 1.0.1>
 *
 * updateAvailable  → installed version is OLDER than currentVersion
 * updateRequired   → installed version is OLDER than minVersion (force update)
 *
 * If the client does not send its installed `version` (older builds), we
 * report no update so we never nag a client we can't reason about.
 */
router.get('/app-version', (req, res) => {
  const app = req.query.app;
  const cfg = APP_VERSIONS[app];
  if (!cfg) {
    return res.status(400).json({ success: false, error: 'Invalid app type. Use ?app=restaurant or ?app=partner' });
  }

  const installed = typeof req.query.version === 'string' ? req.query.version.trim() : '';

  let updateAvailable = false;
  let updateRequired = false;
  if (installed) {
    updateAvailable = compareVersions(installed, cfg.currentVersion) < 0;
    updateRequired = compareVersions(installed, cfg.minVersion) < 0;
  }

  return res.json({
    success: true,
    currentVersion: cfg.currentVersion,
    minVersion: cfg.minVersion,
    downloadUrl: cfg.downloadUrl,
    updateAvailable,
    updateRequired,
  });
});

// ─── POST /api/mobile/register-token ─────────────────────────────────────────
/**
 * Register or refresh a device FCM push token.
 * Body: { token, role, restaurantId?, partnerId?, platform }
 */
router.post(
  '/register-token',
  authenticateToken,
  requireRole('restaurant_owner', 'partner'),
  async (req, res) => {
    try {
      const { token, role, restaurantId, partnerId, platform = 'android' } = req.body;

      if (!token || typeof token !== 'string') {
        return res.status(400).json({ success: false, error: 'token is required' });
      }

      if (!['restaurant_owner', 'partner'].includes(role)) {
        return res.status(400).json({ success: false, error: 'Invalid role' });
      }

      // Validate role matches JWT
      if (req.userRole !== role) {
        return res.status(403).json({ success: false, error: 'Role mismatch' });
      }

      const supabase = getSupabase();

      // Upsert — update existing or insert new record
      const record = {
        role,
        push_token: token,
        platform,
        is_active: true,
        updated_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
      };

      if (role === 'restaurant_owner' && restaurantId) {
        record.restaurant_id = restaurantId;
      }
      if (role === 'partner' && partnerId) {
        record.partner_id = partnerId;
      }

      const { error } = await supabase
        .from('device_tokens')
        .upsert(record, { onConflict: 'push_token' });

      if (error) {
        console.error('[Mobile] register-token error:', error.message);
        return res.status(500).json({ success: false, error: 'Failed to register token' });
      }

      return res.json({ success: true, message: 'Token registered' });
    } catch (err) {
      console.error('[Mobile] register-token unexpected error:', err.message);
      return res.status(500).json({ success: false, error: 'Internal error' });
    }
  }
);

// ─── DELETE /api/mobile/unregister-token ─────────────────────────────────────
/**
 * Deactivate a device token on logout.
 * Body: { token }
 */
router.delete(
  '/unregister-token',
  authenticateToken,
  requireRole('restaurant_owner', 'partner'),
  async (req, res) => {
    try {
      const { token } = req.body;
      if (!token) return res.status(400).json({ success: false, error: 'token is required' });

      const supabase = getSupabase();
      const { error } = await supabase
        .from('device_tokens')
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq('push_token', token);

      if (error) {
        console.error('[Mobile] unregister-token error:', error.message);
        return res.status(500).json({ success: false, error: 'Failed to unregister token' });
      }

      return res.json({ success: true, message: 'Token deactivated' });
    } catch (err) {
      console.error('[Mobile] unregister-token unexpected error:', err.message);
      return res.status(500).json({ success: false, error: 'Internal error' });
    }
  }
);

// ─── POST /api/mobile/register-customer-token ────────────────────────────────
/**
 * Register or refresh an Expo push token for the customer app.
 * Body: { token, platform? }
 * Auth: any authenticated Supabase user (customer JWT from expo-notifications).
 *
 * Uses UPSERT on push_token (unique) to handle token refresh gracefully.
 * Supports multiple devices per customer — each physical device gets its own row.
 */
router.post('/register-customer-token', authenticateToken, async (req, res) => {
  try {
    const customerId = req.user.id; // Supabase auth UID = customer.id
    const { token, platform = 'expo' } = req.body;

    if (!token || typeof token !== 'string') {
      return res.status(400).json({ success: false, error: 'token is required' });
    }

    // Accept both FCM registration tokens (native, used for direct FCM V1 delivery)
    // and legacy Expo push tokens (ExponentPushToken[...]) for backwards compat.
    // FCM tokens are long opaque strings; Expo tokens start with ExponentPushToken.
    if (token.trim().length < 10) {
      return res.status(400).json({ success: false, error: 'Invalid token' });
    }

    const supabase = getSupabase();

    const { error } = await supabase
      .from('customer_device_tokens')
      .upsert(
        {
          customer_id: customerId,
          push_token:  token,
          platform,
          is_active:   true,
          updated_at:  new Date().toISOString(),
        },
        { onConflict: 'push_token' }
      );

    if (error) {
      console.error('[Mobile] register-customer-token error:', error.message);
      return res.status(500).json({ success: false, error: 'Failed to register token' });
    }

    console.log(`[Mobile] Customer push token registered: customer=${customerId} platform=${platform}`);
    return res.json({ success: true, message: 'Token registered' });
  } catch (err) {
    console.error('[Mobile] register-customer-token unexpected error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ─── DELETE /api/mobile/unregister-customer-token ────────────────────────────
/**
 * Deactivate a customer push token on logout or account switch.
 * Body: { token }
 * Auth: any authenticated Supabase user.
 *
 * Also deactivates all tokens for this customer when token is omitted,
 * which handles the "logout from all devices" case.
 */
router.delete('/unregister-customer-token', authenticateToken, async (req, res) => {
  try {
    const customerId = req.user.id;
    const { token, all } = req.body;

    if (!token && !all) {
      return res.status(400).json({ success: false, error: 'token or all=true is required' });
    }

    const supabase = getSupabase();

    let query = supabase
      .from('customer_device_tokens')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq('customer_id', customerId);  // ownership — always scope to current customer

    if (token) {
      query = query.eq('push_token', token);
    }
    // If all=true: deactivate ALL tokens for this customer (logout all devices)

    const { error } = await query;
    if (error) {
      console.error('[Mobile] unregister-customer-token error:', error.message);
      return res.status(500).json({ success: false, error: 'Failed to unregister token' });
    }

    return res.json({ success: true, message: 'Token deactivated' });
  } catch (err) {
    console.error('[Mobile] unregister-customer-token unexpected error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

module.exports = router;
