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

// Current app versions — update these when releasing new APKs
const APP_VERSIONS = {
  restaurant: {
    currentVersion: '1.0.1',
    minVersion:     '1.0.0',
    downloadUrl:    'https://www.niva2026.in/download/NIVA-Restaurant.apk',
    updateRequired: false,
    updateAvailable: true,  // prompt existing 1.0.0 users to update
  },
  partner: {
    currentVersion: '1.0.0',
    minVersion:     '1.0.0',
    downloadUrl:    'https://www.niva2026.in/download/NIVA-Partner.apk',
    updateRequired: false,
    updateAvailable: false,
  },
};

// ─── GET /api/mobile/app-version ─────────────────────────────────────────────
/**
 * Public endpoint — no auth required.
 * Returns version info for update-check logic in the mobile app.
 */
router.get('/app-version', (req, res) => {
  const app = req.query.app;
  if (!app || !APP_VERSIONS[app]) {
    return res.status(400).json({ success: false, error: 'Invalid app type. Use ?app=restaurant or ?app=partner' });
  }
  return res.json({ success: true, ...APP_VERSIONS[app] });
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
