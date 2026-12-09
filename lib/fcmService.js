/**
 * FCM Push Notification Service — NIVA Backend
 *
 * Uses Firebase Cloud Messaging HTTP v1 API with Service Account authentication.
 * The Legacy API (deprecated June 2023, shut down June 2024) is NOT used.
 *
 * Authentication flow:
 *   1. Load service account JSON (placed in NIVA-Backend/ folder, NOT committed to git)
 *   2. Create a signed JWT assertion using the service account's private key
 *   3. Exchange the JWT for a short-lived OAuth2 access token from Google
 *   4. Use that token to call the FCM v1 API for each device
 *
 * Config (.env):
 *   FCM_SERVICE_ACCOUNT_RESTAURANT=./niva-restaurant-service-account.json
 *   FCM_SERVICE_ACCOUNT_PARTNER=./niva-partner-service-account.json
 *
 * KEY PRINCIPLE:
 *   - Backend ALWAYS determines recipients — never the mobile client
 *   - Push failures are non-fatal — order operations always succeed
 *   - Invalid tokens are deactivated automatically
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getSupabase } = require('./supabase');

// ─── OAuth2 token cache ───────────────────────────────────────────────────────
// Cache access tokens per project to avoid unnecessary JWT exchanges
const tokenCache = new Map(); // projectId → { token, expiresAt }

/**
 * Load a service account — from JSON file path or from an env var containing
 * the entire JSON string (useful for Vercel where file uploads aren't possible).
 *
 * Priority:
 *   1. FCM_SERVICE_ACCOUNT_RESTAURANT_JSON / FCM_SERVICE_ACCOUNT_PARTNER_JSON
 *      (env var containing the full JSON string — used in Vercel)
 *   2. FCM_SERVICE_ACCOUNT_RESTAURANT / FCM_SERVICE_ACCOUNT_PARTNER
 *      (file path — used locally)
 *
 * Returns null if neither is configured (push silently disabled).
 */
function loadServiceAccount(filePath, jsonEnvVar) {
  // Try inline JSON first (Vercel)
  if (jsonEnvVar) {
    try { return JSON.parse(jsonEnvVar); }
    catch (e) { console.error('[FCM] Failed to parse inline service account JSON:', e.message); }
  }
  // Try file path (local)
  if (!filePath) return null;
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(resolved)) {
    console.warn('[FCM] Service account file not found:', resolved);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (e) {
    console.error('[FCM] Failed to parse service account JSON:', e.message);
    return null;
  }
}

/**
 * Create a signed JWT for Google OAuth2 token exchange.
 * Uses RS256 (RSA + SHA-256) with the service account private key.
 */
function createJwt(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: serviceAccount.client_email,
    sub: serviceAccount.client_email,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600, // 1 hour
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
  })).toString('base64url');

  const unsigned = `${header}.${payload}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(unsigned);
  const signature = sign.sign(serviceAccount.private_key, 'base64url');

  return `${unsigned}.${signature}`;
}

/**
 * Exchange a JWT for a Google OAuth2 access token.
 * Caches the result until 5 minutes before expiry.
 */
async function getAccessToken(serviceAccount) {
  const projectId = serviceAccount.project_id;
  const cached = tokenCache.get(projectId);
  if (cached && cached.expiresAt > Date.now() + 300_000) {
    return cached.token;
  }

  const jwt = createJwt(serviceAccount);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: jwt,
  });

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`OAuth2 token exchange failed: ${response.status} ${text}`);
  }

  const data = await response.json();
  tokenCache.set(projectId, {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in * 1000),
  });
  return data.access_token;
}

/**
 * Send a single push notification via FCM HTTP v1 API.
 */
async function sendFcmV1(serviceAccount, deviceToken, payload) {
  const accessToken = await getAccessToken(serviceAccount);
  const projectId = serviceAccount.project_id;

  // ── Data-only message (no top-level `notification` block) ──────────────────
  // WHY: When a message contains a `notification` block, FCM displays it
  // automatically via the system tray and does NOT call onMessageReceived()
  // when the app is backgrounded or killed. This means NivaFcmService never
  // gets a chance to start the looping siren.
  //
  // With a data-only message, Android always delivers it to
  // NivaFcmService.onMessageReceived() regardless of app state.
  // NivaFcmService then starts NivaSirenService which posts its own
  // foreground notification + plays the looping sound.
  //
  // The title/body are passed inside the `data` map so the native service
  // can build its own notification with the correct channel and sound.
  const message = {
    message: {
      token: deviceToken,
      // NO `notification` key — data-only so onMessageReceived always fires
      data: Object.fromEntries(
        Object.entries({
          ...payload.data,
          title: payload.title,
          body: payload.body,
        }).map(([k, v]) => [k, String(v)])
      ),
      android: {
        priority: 'HIGH',
        direct_boot_ok: true,
      },
    },
  };

  const response = await fetch(
    `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(message),
    }
  );

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    // UNREGISTERED = token no longer valid
    if (body?.error?.status === 'UNREGISTERED' || body?.error?.status === 'INVALID_ARGUMENT') {
      return { success: false, invalidToken: true };
    }
    console.error('[FCM] v1 send error:', response.status, JSON.stringify(body));
    return { success: false, invalidToken: false };
  }

  return { success: true, invalidToken: false };
}

// ─── Recipient resolution ─────────────────────────────────────────────────────

async function getRestaurantTokens(restaurantId) {
  if (!restaurantId) return [];
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('device_tokens')
    .select('push_token')
    .eq('restaurant_id', restaurantId)
    .eq('role', 'restaurant_owner')
    .eq('is_active', true);
  if (error) { console.error('[FCM] getRestaurantTokens error:', error.message); return []; }
  return (data || []).map(r => r.push_token).filter(Boolean);
}

async function getEligiblePartnerTokens(hostelType) {
  if (!hostelType) return [];
  const supabase = getSupabase();
  const gender = hostelType === 'boys' ? 'male' : 'female';
  const { data, error } = await supabase
    .from('device_tokens')
    .select('push_token, partner_id, partners!inner(gender, is_online, active)')
    .eq('role', 'partner')
    .eq('is_active', true)
    .eq('partners.gender', gender)
    .eq('partners.is_online', true)
    .eq('partners.active', true);
  if (error) { console.error('[FCM] getEligiblePartnerTokens error:', error.message); return []; }
  return (data || []).map(r => r.push_token).filter(Boolean);
}

/**
 * Tokens for ALL online + active partners, regardless of gender.
 * Used for Block Delivery, which is NOT gender-restricted — both male and
 * female partners are eligible (requirement §6). Optionally scoped to a college.
 */
async function getAllOnlinePartnerTokens(collegeId) {
  const supabase = getSupabase();
  let query = supabase
    .from('device_tokens')
    .select('push_token, partner_id, partners!inner(is_online, active, college_id)')
    .eq('role', 'partner')
    .eq('is_active', true)
    .eq('partners.is_online', true)
    .eq('partners.active', true);
  // College scoping is applied only when we can do so without risk of dropping
  // partners whose college_id is not yet set (legacy rows). When collegeId is
  // given we include matching OR null-college partners.
  const { data, error } = await query;
  if (error) { console.error('[FCM] getAllOnlinePartnerTokens error:', error.message); return []; }
  let rows = data || [];
  if (collegeId) {
    rows = rows.filter(r => {
      const c = r.partners?.college_id;
      return !c || c === collegeId;
    });
  }
  return rows.map(r => r.push_token).filter(Boolean);
}

async function deactivateTokens(tokens) {
  if (!tokens || tokens.length === 0) return;
  const supabase = getSupabase();
  const { error } = await supabase
    .from('device_tokens')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .in('push_token', tokens);
  if (error) console.error('[FCM] deactivateTokens error:', error.message);
}

// ─── Main send function ───────────────────────────────────────────────────────

/**
 * Send push notifications to a list of device tokens.
 * Uses the appropriate service account based on the token's app type.
 * Sends sequentially in small batches to avoid rate limits.
 */
async function sendPushNotifications(tokens, payload, serviceAccount) {
  if (!tokens || tokens.length === 0) return;
  if (!serviceAccount) {
    console.warn('[FCM] No service account — push skipped');
    return;
  }

  const uniqueTokens = [...new Set(tokens)];
  const invalidTokens = [];
  let successCount = 0;

  // Send concurrently in groups of 10 to avoid hammering FCM
  for (let i = 0; i < uniqueTokens.length; i += 10) {
    const batch = uniqueTokens.slice(i, i + 10);
    const results = await Promise.allSettled(
      batch.map(token => sendFcmV1(serviceAccount, token, payload))
    );
    results.forEach((result, idx) => {
      if (result.status === 'fulfilled') {
        if (result.value.success) successCount++;
        else if (result.value.invalidToken) invalidTokens.push(batch[idx]);
      }
    });
  }

  if (invalidTokens.length > 0) await deactivateTokens(invalidTokens);
  console.log(`[FCM] Sent ${successCount}/${uniqueTokens.length} notifications`);
}

// ─── Load service accounts once at startup ───────────────────────────────────

const restaurantSA = loadServiceAccount(
  process.env.FCM_SERVICE_ACCOUNT_RESTAURANT || './niva-restaurant-service-account.json',
  process.env.FCM_SERVICE_ACCOUNT_RESTAURANT_JSON
);

const partnerSA = loadServiceAccount(
  process.env.FCM_SERVICE_ACCOUNT_PARTNER || './niva-partner-service-account.json',
  process.env.FCM_SERVICE_ACCOUNT_PARTNER_JSON
);

// ─── High-level notification functions ───────────────────────────────────────

async function pushRestaurantNewOrder(order) {
  if (!order?.id || !order?.restaurant_id) return;
  try {
    const tokens = await getRestaurantTokens(order.restaurant_id);
    if (tokens.length === 0) return;
    const orderNumber = order.order_number ?? String(order.id).slice(0, 8).toUpperCase();
    await sendPushNotifications(tokens, {
      title: 'New NIVA Order 🍽️',
      body: `Order #${orderNumber} is waiting for your action.`,
      data: {
        type: 'restaurant_new_order',
        orderId: order.id,
        orderNumber,
        restaurantId: order.restaurant_id,
      },
    }, restaurantSA);
  } catch (err) {
    console.error('[FCM] pushRestaurantNewOrder error:', err.message);
  }
}

async function pushPartnerNewDelivery(order) {
  if (!order?.id) return;
  try {
    const hostelType = order.hostel_type;
    if (!hostelType) return;
    const tokens = await getEligiblePartnerTokens(hostelType);
    if (tokens.length === 0) {
      console.log(`[PARTNER_NOTIFICATION] order_id=${order.id} event=AVAILABLE hostelType=${hostelType} device_count=0 (no eligible online partners with tokens)`);
      return;
    }
    const orderNumber = order.order_number ?? String(order.id).slice(0, 8).toUpperCase();
    const isNivaFoods = !!order.restaurant_id;
    await sendPushNotifications(tokens, {
      title: 'New Delivery Request 🚴',
      body: `Order #${orderNumber} is available.`,
      data: {
        type: 'partner_new_delivery',
        orderId: order.id,
        orderNumber,
        deliveryType: isNivaFoods ? 'niva_foods_room' : 'niva_deliveries',
      },
    }, partnerSA);
    console.log(`[PARTNER_NOTIFICATION] order_id=${order.id} order_number=${orderNumber} event=AVAILABLE hostelType=${hostelType} device_count=${tokens.length}`);
  } catch (err) {
    console.error('[FCM] pushPartnerNewDelivery error:', err.message);
  }
}

/**
 * Push a new Block Delivery to all eligible online partners (both genders).
 * Mirrors pushPartnerNewDelivery but uses the gender-agnostic token query so
 * Block orders actually reach partners (previously they never did).
 */
async function pushPartnerNewBlockDelivery(order) {
  if (!order?.id) return;
  try {
    const tokens = await getAllOnlinePartnerTokens(order.college_id);
    if (tokens.length === 0) {
      console.log(`[PARTNER_NOTIFICATION] order_id=${order.id} event=AVAILABLE type=block device_count=0 (no eligible online partners)`);
      return;
    }
    const orderNumber = order.order_number ?? String(order.id).slice(0, 8).toUpperCase();
    await sendPushNotifications(tokens, {
      title: 'New Block Delivery 🚴',
      body: `Order #${orderNumber} is available.`,
      data: {
        type: 'partner_new_delivery',
        orderId: order.id,
        orderNumber,
        deliveryType: 'block',
      },
    }, partnerSA);
    console.log(`[PARTNER_NOTIFICATION] order_id=${order.id} order_number=${orderNumber} event=AVAILABLE type=block device_count=${tokens.length}`);
  } catch (err) {
    console.error('[FCM] pushPartnerNewBlockDelivery error:', err.message);
  }
}

/**
 * Send a silent stop-siren FCM data message to ALL partner devices that could
 * be alerting for this order when another partner accepts it.
 *
 * Key design decisions:
 *   1. We query ALL device_tokens for active partners of the matching gender —
 *      regardless of is_active flag on the token or is_online on the partner.
 *      A partner who toggled offline may still have their siren playing (they
 *      received the notification while online), and their token may have been
 *      marked is_active=false when they went offline. We must still reach them.
 *
 *   2. The message has no `notification` block — it is a pure data message so
 *      NivaFcmService.onMessageReceived() is ALWAYS called by the FCM SDK,
 *      even when the app is completely dead. NivaFcmService then sends
 *      ACTION_STOP_ALL to NivaSirenService.
 *
 *   3. android.priority = HIGH ensures FCM wakes up the device process.
 *
 * @param {string} orderId    - The order that was accepted
 * @param {string} hostelType - 'boys' | 'girls'
 */
async function pushPartnerStopSiren(orderId, hostelType) {
  if (!orderId) return;
  try {
    const supabase = getSupabase();

    let partnerTokenRows, error;

    if (hostelType) {
      // Normal path: scope to partners of the matching gender so we don't
      // needlessly wake up partners on the opposite hostel side.
      const gender = hostelType === 'boys' ? 'male' : 'female';

      // Fetch ALL tokens for active partners of this gender — is_active on the
      // token and is_online on the partner are intentionally NOT filtered so we
      // reach partners who may be offline but whose siren is still playing.
      ({ data: partnerTokenRows, error } = await supabase
        .from('device_tokens')
        .select('push_token, partners!inner(gender, active)')
        .eq('role', 'partner')
        .eq('partners.gender', gender)
        .eq('partners.active', true));
    } else {
      // Fallback: hostel_type missing on the order (data gap or legacy record).
      // Broadcast stop to ALL active partners — belt-and-suspenders so no
      // siren keeps running because of a missing field.
      console.warn(`[FCM] pushPartnerStopSiren: orderId=${orderId} hostelType is null — broadcasting to ALL active partners`);
      ({ data: partnerTokenRows, error } = await supabase
        .from('device_tokens')
        .select('push_token, partners!inner(active)')
        .eq('role', 'partner')
        .eq('partners.active', true));
    }

    if (error) {
      console.error('[FCM] pushPartnerStopSiren token query error:', error.message);
      return;
    }

    const allTokens = [...new Set(
      (partnerTokenRows || []).map(r => r.push_token).filter(Boolean)
    )];

    if (allTokens.length === 0) {
      console.log(`[FCM] pushPartnerStopSiren: no partner tokens for hostelType=${hostelType}`);
      return;
    }

    await sendPushNotifications(allTokens, {
      title: '',
      body: '',
      data: {
        type: 'partner_stop_siren',
        orderId,
      },
    }, partnerSA);

    console.log(`[PARTNER_NOTIFICATION] order_id=${orderId} event=ASSIGNED hostelType=${hostelType} stop_sent_to=${allTokens.length} device(s)`);
  } catch (err) {
    console.error('[FCM] pushPartnerStopSiren error:', err.message);
  }
}

/**
 * Send a silent stop-siren FCM data message to ALL restaurant devices that
 * could be alerting for this order when another restaurant device accepts it.
 *
 * Design decisions:
 *   1. Query ALL device_tokens for this restaurant (role=restaurant_owner,
 *      restaurant_id matches). We do NOT filter by is_active so we catch
 *      devices whose tokens may have been temporarily deactivated.
 *   2. Pure data message (no `notification` block) → NivaFcmService always
 *      fires onMessageReceived even when the app is killed.
 *   3. android.priority = HIGH ensures FCM wakes up the device process.
 *   4. The message carries the exact orderId so only THAT order's siren stops.
 *
 * @param {string} orderId      - The order that was just accepted
 * @param {string} restaurantId - UUID of the restaurant
 */
async function pushRestaurantStopSiren(orderId, restaurantId) {
  if (!orderId || !restaurantId) return;
  try {
    const tokens = await getRestaurantTokens(restaurantId);
    if (tokens.length === 0) {
      console.log(`[FCM] pushRestaurantStopSiren: no restaurant tokens for restaurantId=${restaurantId}`);
      return;
    }
    await sendPushNotifications(tokens, {
      title: '',
      body: '',
      data: {
        type: 'restaurant_stop_siren',
        orderId,
        restaurantId,
      },
    }, restaurantSA);
    console.log(`[FCM] pushRestaurantStopSiren: stop sent for orderId=${orderId} to ${tokens.length} device(s)`);
  } catch (err) {
    console.error('[FCM] pushRestaurantStopSiren error:', err.message);
  }
}

module.exports = {
  getRestaurantTokens,
  getEligiblePartnerTokens,
  getAllOnlinePartnerTokens,
  sendPushNotifications,
  pushRestaurantNewOrder,
  pushRestaurantStopSiren,
  pushPartnerNewDelivery,
  pushPartnerNewBlockDelivery,
  pushPartnerStopSiren,
  deactivateTokens,
};
