/**
 * Mobile API Router — NIVA Mobile Apps
 * Mounted at: /api/mobile
 *
 * Endpoints:
 *   POST /register-token    — register a device FCM token
 *   DELETE /unregister-token — deactivate a device token on logout
 *   GET /app-version        — check current app version for update prompts
 *
 * All token endpoints require a valid auth token (restaurant_owner or partner role).
 * The backend validates the role and associates the token with the correct account.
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
    currentVersion: '1.0.2',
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

module.exports = router;
