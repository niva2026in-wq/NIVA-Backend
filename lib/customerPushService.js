/**
 * Customer Push Notification Service — NIVA Backend
 *
 * Sends push notifications to NIVA customer app devices via FCM HTTP v1 API
 * using the same Firebase service account (niva-93f96) already used for the
 * restaurant app. This bypasses the Expo Push Service entirely, which requires
 * either a legacy FCM server key (disabled by Google) or EAS FCM V1 credentials
 * (plan-restricted). Direct FCM V1 gives us full control and no extra setup.
 *
 * The customer app registers its native FCM token via
 *   POST /api/mobile/register-customer-token
 * and stores it in customer_device_tokens. The backend fetches those tokens
 * and calls the FCM v1 messages:send endpoint for each device.
 *
 * Also persists in-app notifications to customer_notifications so the
 * in-app notification centre shows them even if push was not received.
 *
 * Key principles:
 *   - Never throws — notification failures MUST NOT block order operations.
 *   - Deduplication via UNIQUE constraint on (customer_id, order_id, type).
 *   - Invalid FCM tokens are deactivated automatically.
 *   - Backend is the ONLY push initiator — never the client.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getSupabase } = require('./supabase');
const { classifyFcmSend, dedupeTokenRows, summarizeResults } = require('./notificationDelivery');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── FCM V1 Service Account ───────────────────────────────────────────────────
// Same Firebase project (niva-93f96) used by the restaurant app.

function loadCustomerServiceAccount() {
  // Vercel: inline JSON env var
  const json = process.env.FCM_SERVICE_ACCOUNT_RESTAURANT_JSON;
  if (json) {
    try { return JSON.parse(json); } catch {}
  }
  // Local: file path
  const filePath = process.env.FCM_SERVICE_ACCOUNT_RESTAURANT || './niva-restaurant-service-account.json';
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
  if (fs.existsSync(resolved)) {
    try { return JSON.parse(fs.readFileSync(resolved, 'utf8')); } catch {}
  }
  console.warn('[CustomerPush] FCM service account not found — push disabled');
  return null;
}

// ─── OAuth2 token cache ───────────────────────────────────────────────────────
let _accessToken = null;
let _tokenExpiresAt = 0;

function createJwt(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header  = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: sa.client_email, sub: sa.client_email,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
  })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(unsigned);
  return `${unsigned}.${sign.sign(sa.private_key, 'base64url')}`;
}

async function getAccessToken(sa) {
  if (_accessToken && _tokenExpiresAt > Date.now() + 300_000) return _accessToken;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: createJwt(sa) }).toString(),
  });
  if (!res.ok) throw new Error(`OAuth2 token exchange failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  _accessToken = data.access_token;
  _tokenExpiresAt = Date.now() + (data.expires_in * 1000);
  return _accessToken;
}

// Max transient-failure retries per token (network / 5xx / UNAVAILABLE / quota).
const FCM_MAX_RETRIES = 2;

/**
 * Pull the messaging FcmError code out of an FCM v1 error body, e.g.
 * error.details[] = [{ '@type': '...FcmError', errorCode: 'UNREGISTERED' }].
 */
function extractFcmErrorCode(errBody) {
  const details = errBody?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const d of details) {
    if (d && typeof d.errorCode === 'string') return d.errorCode;
  }
  return null;
}

/**
 * Send a notification to one FCM device token via FCM HTTP v1.
 *
 * Classifies every failure (see lib/notificationDelivery.classifyFcmSend) so we
 * retry transient errors, surface auth/config problems, and deactivate a token
 * ONLY when Firebase confirms it is unregistered — never on a payload, quota or
 * authentication error (that was the bug that silently pruned live tokens).
 *
 * @returns {Promise<{ success:boolean, deactivate:boolean, retryable:boolean, category:string }>}
 */
async function sendFcmMessage(sa, deviceToken, title, body, data = {}) {
  const message = {
    message: {
      token: deviceToken,
      notification: { title, body },
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
      android: {
        priority: 'HIGH',
        notification: { channel_id: 'niva_orders', sound: 'default' },
      },
    },
  };

  let last = { success: false, deactivate: false, retryable: false, category: 'unknown' };

  for (let attempt = 0; attempt <= FCM_MAX_RETRIES; attempt++) {
    try {
      const accessToken = await getAccessToken(sa);
      const res = await fetch(
        `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
          body: JSON.stringify(message),
        }
      );
      if (res.ok) return { success: true, deactivate: false, retryable: false, category: 'ok' };

      const errBody = await res.json().catch(() => ({}));
      last = classifyFcmSend({
        httpStatus: res.status,
        status: errBody?.error?.status,
        errorCode: extractFcmErrorCode(errBody),
      });
      if (last.category === 'auth') {
        // Config problem (bad service account / sender mismatch) — log loudly ONCE
        // per send; retrying will not help, so stop immediately.
        console.error('[CustomerPush] FCM auth/config error:', res.status, errBody?.error?.status);
        return last;
      }
      if (!last.retryable) return last;
    } catch (err) {
      // fetch threw / token exchange failed → transient.
      last = classifyFcmSend({ networkError: true });
      if (attempt === 0) console.warn('[CustomerPush] sendFcmMessage transient error:', err.message);
    }
    if (attempt < FCM_MAX_RETRIES) await sleep(300 * (attempt + 1)); // 300ms, 600ms backoff
  }
  return last;
}

/**
 * Detect whether a stored token is an Expo push token (legacy) or a native
 * FCM registration token. Expo tokens start with ExponentPushToken or ExpoPushToken.
 * Native FCM tokens are long opaque strings with no such prefix.
 */
function isExpoToken(token) {
  return token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken[');
}

/**
 * Send via legacy Expo Push Service (kept for any old Expo tokens still in DB).
 */

// ─── Notification templates ───────────────────────────────────────────────────

const NOTIFICATION_TEMPLATES = {
  order_placed: {
    title: 'Order Confirmed',
    getBody: (num, restaurant) =>
      `Your order #${num}${restaurant ? ` from ${restaurant}` : ''} has been placed successfully.`,
  },
  order_accepted: {
    title: 'Order Accepted',
    getBody: (num, restaurant) =>
      `${restaurant || 'The restaurant'} has accepted your order #${num}.`,
  },
  order_preparing: {
    title: 'Preparing Your Order',
    getBody: (num, restaurant) =>
      `${restaurant || 'The restaurant'} is preparing your order #${num}.`,
  },
  order_prepared: {
    title: 'Order Ready',
    getBody: (num, restaurant) =>
      `Your order #${num} has been prepared${restaurant ? ` by ${restaurant}` : ''}.`,
  },
  order_arrived: {
    title: 'Arrived at Campus',
    getBody: (num) =>
      `Your order #${num} has arrived at campus. Delivery is on the way!`,
  },
  order_out_for_delivery: {
    title: 'Out for Delivery',
    getBody: (num) =>
      `Your order #${num} is on its way to you!`,
  },
  order_delivered: {
    title: 'Order Delivered',
    getBody: (num, restaurant) =>
      `Your order #${num} has been delivered. Enjoy your meal!`,
  },
  order_cancelled: {
    title: 'Order Cancelled',
    getBody: (num) =>
      `Your order #${num} has been cancelled.`,
  },
};

// Map backend order status values to notification type keys
const STATUS_TO_TYPE = {
  placed:            'order_placed',
  taken:             'order_accepted',
  preparing:         'order_preparing',
  prepared:          'order_prepared',
  arrived_at_campus: 'order_arrived',
  out_for_delivery:  'order_out_for_delivery',
  delivered:         'order_delivered',
  cancelled:         'order_cancelled',
};

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Persist an in-app notification. Uses ON CONFLICT DO NOTHING for idempotency.
 * The unique constraint on (customer_id, order_id, type) prevents duplicates.
 */
async function saveInAppNotification(supabase, { customerId, orderId, orderNumber, restaurantName, type, title, body }) {
  try {
    const { error } = await supabase
      .from('customer_notifications')
      .insert({
        customer_id:     customerId,
        order_id:        orderId    || null,
        order_number:    orderNumber || null,
        restaurant_name: restaurantName || null,
        type,
        title,
        body,
      });

    // 23505 = unique_violation — duplicate notification, silently skip
    if (error && error.code !== '23505') {
      console.error('[CustomerPush] saveInAppNotification error:', error.message);
    } else if (!error) {
      console.log(`[CustomerPush] In-app notification saved: type=${type} order=${orderId}`);
    }
  } catch (err) {
    console.error('[CustomerPush] saveInAppNotification unexpected error:', err.message);
  }
}

/**
 * Fetch all active Expo push tokens for a customer.
 */
async function getCustomerTokens(supabase, customerId) {
  try {
    const { data, error } = await supabase
      .from('customer_device_tokens')
      .select('push_token')
      .eq('customer_id', customerId)
      .eq('is_active', true);

    if (error) {
      console.error('[CustomerPush] getCustomerTokens error:', error.message);
      return [];
    }
    return (data || []).map(r => r.push_token).filter(Boolean);
  } catch (err) {
    console.error('[CustomerPush] getCustomerTokens unexpected error:', err.message);
    return [];
  }
}

/**
 * Deactivate push tokens that Expo reported as invalid.
 */
async function deactivateTokens(supabase, tokens) {
  if (!tokens || tokens.length === 0) return;
  try {
    const { error } = await supabase
      .from('customer_device_tokens')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .in('push_token', tokens);
    if (error) console.error('[CustomerPush] deactivateTokens error:', error.message);
  } catch (err) {
    console.error('[CustomerPush] deactivateTokens unexpected error:', err.message);
  }
}

/**
 * Send a batch of Expo push notifications (legacy path — Expo tokens only).
 * Automatically handles token deactivation on DeviceNotRegistered errors.
 */
async function sendExpoPushBatch(supabase, tokens, payload) {
  if (!tokens || tokens.length === 0) return;

  // Filter to Expo-format tokens only
  const expoTokens = tokens.filter(isExpoToken);
  if (expoTokens.length === 0) return;

  const messages = expoTokens.map(token => ({
    to:        token,
    title:     payload.title,
    body:      payload.body,
    data:      payload.data || {},
    sound:     'default',
    priority:  'high',
    channelId: 'niva_orders',
  }));

  try {
    const response = await fetch(EXPO_PUSH_API, {
      method:  'POST',
      headers: {
        'Accept':          'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type':    'application/json',
      },
      body: JSON.stringify(messages),
    });

    if (!response.ok) {
      const text = await response.text();
      console.error('[CustomerPush] Expo API HTTP error:', response.status, text);
      return;
    }

    const result = await response.json();
    const results = result.data || [];
    const invalidTokens = [];
    let successCount = 0;

    results.forEach((r, idx) => {
      if (r.status === 'ok') {
        successCount++;
      } else if (r.status === 'error') {
        const errCode = (r.details || {}).error;
        if (errCode === 'DeviceNotRegistered' || errCode === 'InvalidCredentials') {
          invalidTokens.push(tokens[idx]);
        }
        console.warn(`[CustomerPush] Token error for ${tokens[idx]}: ${r.message} (${errCode})`);
      }
    });

    if (invalidTokens.length > 0) {
      await deactivateTokens(supabase, invalidTokens);
    }

    console.log(`[CustomerPush] Push sent ${successCount}/${tokens.length} to customer`);
  } catch (err) {
    console.error('[CustomerPush] sendExpoPushBatch error:', err.message);
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Notify a customer about an order status change.
 *
 * Actions:
 *   1. Persists an in-app notification to customer_notifications (idempotent).
 *   2. Sends an Expo push notification to all active customer devices.
 *
 * NEVER throws — notification failure must not roll back a status update.
 *
 * @param {object} order - Must include: id, customer_id, order_number.
 *                         Optional: vendor_name (restaurant display name).
 * @param {string} status - Backend order status value (e.g. 'taken', 'delivered').
 */
async function notifyCustomerOrderStatus(order, status) {
  if (!order || !order.id) return;

  const customerId = order.customer_id;
  if (!customerId) {
    console.warn('[CustomerPush] No customer_id on order', order.id, '— skipping');
    return;
  }

  const type = STATUS_TO_TYPE[status];
  if (!type) {
    // Status not mapped (e.g. internal admin-only statuses) — silently skip
    return;
  }

  const template = NOTIFICATION_TEMPLATES[type];
  if (!template) return;

  const orderNumber = order.order_number || String(order.id).slice(0, 8).toUpperCase();
  const restaurantName = order.vendor_name || order.restaurant_name || null;
  const title = template.title;
  const body  = template.getBody(orderNumber, restaurantName);

  const supabase = getSupabase();

  try {
    // 1. Save in-app notification (idempotent via unique constraint)
    await saveInAppNotification(supabase, {
      customerId,
      orderId:        order.id,
      orderNumber,
      restaurantName,
      type,
      title,
      body,
    });

    // 2. Send push to all active devices (FCM V1 for native tokens, Expo fallback for legacy)
    const tokens = await getCustomerTokens(supabase, customerId);
    if (tokens.length > 0) {
      const sa = loadCustomerServiceAccount();
      const pushData = { type: 'order_status', orderId: order.id, orderNumber, status };

      const fcmTokens  = tokens.filter(t => !isExpoToken(t));
      const expoTokens = tokens.filter(t =>  isExpoToken(t));

      // FCM V1 — native tokens. Only deactivate tokens FCM CONFIRMS as
      // unregistered (result.deactivate); never on transient / auth errors.
      if (sa && fcmTokens.length > 0) {
        const invalid = [];
        for (const token of fcmTokens) {
          const result = await sendFcmMessage(sa, token, title, body, pushData);
          if (result.deactivate) invalid.push(token);
        }
        if (invalid.length > 0) await deactivateTokens(supabase, invalid);
      }

      // Expo legacy fallback
      if (expoTokens.length > 0) {
        await sendExpoPushBatch(supabase, expoTokens, { title, body, data: pushData });
      }
    } else {
      console.log(`[CustomerPush] No active tokens for customer ${customerId} — in-app only`);
    }
  } catch (err) {
    console.error('[CustomerPush] notifyCustomerOrderStatus error (non-fatal):', err.message);
  }
}

module.exports = {
  notifyCustomerOrderStatus,
  STATUS_TO_TYPE,
  NOTIFICATION_TEMPLATES,

  /**
   * Send an admin broadcast notification to a list of customers.
   *
   * Actions:
   *   1. Insert one customer_notifications row per customer (idempotent via
   *      UNIQUE(customer_id, broadcast_id) — duplicates are silently skipped).
   *   2. Fetch all active push tokens for those customers (customer_id included
   *      so we can track how many customers have ≥1 device registered).
   *   3. Send FCM V1 for native tokens; Expo Push Service for legacy tokens.
   *   4. Deactivate any tokens FCM/Expo reports as invalid.
   *   5. Return delivery statistics { customerCount, customersWithDevices, deviceCount, successCount, failureCount }.
   *
   * NEVER throws — broadcast failures must not break the admin request.
   *
   * @param {object} opts
   * @param {string}   opts.broadcastId  — UUID from notification_broadcasts table
   * @param {string[]} opts.customerIds  — Supabase auth UIDs to target
   * @param {string}   opts.title        — Notification title
   * @param {string}   opts.body         — Notification body
   * @returns {Promise<{ customerCount, customersWithDevices, deviceCount, successCount, failureCount }>}
   */
  async sendBroadcastToCustomers({ broadcastId, customerIds, title, body }) {
    if (!customerIds || customerIds.length === 0) {
      return { customerCount: 0, customersWithDevices: 0, deviceCount: 0, successCount: 0, failureCount: 0 };
    }

    const supabase = getSupabase();

    // ── Step 1: insert in-app notifications (batch, idempotent) ───────────────
    const NOTIF_BATCH = 500;
    for (let i = 0; i < customerIds.length; i += NOTIF_BATCH) {
      const chunk = customerIds.slice(i, i + NOTIF_BATCH);
      const rows  = chunk.map(cid => ({
        customer_id:  cid,
        broadcast_id: broadcastId,
        type:         'admin_broadcast',
        title,
        body,
      }));
      try {
        const { error } = await supabase
          .from('customer_notifications')
          .insert(rows, { count: 'none' });
        // 23505 = unique_violation — customer already has this broadcast notif, skip
        if (error && error.code !== '23505') {
          console.error('[CustomerPush] broadcast in-app insert error:', error.message);
        }
      } catch (err) {
        console.error('[CustomerPush] broadcast in-app insert unexpected:', err.message);
      }
    }

    // ── Step 2: fetch all active tokens for the target customers ──────────────
    // Select customer_id alongside push_token so we can track how many customers
    // actually have at least one registered device (vs just counting tokens).
    // Supabase `.in()` supports up to 1000 items per call; chunk for larger sets.
    let tokenRows = []; // { customer_id, push_token }
    try {
      const TOKEN_FETCH_BATCH = 1000;
      for (let i = 0; i < customerIds.length; i += TOKEN_FETCH_BATCH) {
        const chunk = customerIds.slice(i, i + TOKEN_FETCH_BATCH);
        const { data, error } = await supabase
          .from('customer_device_tokens')
          .select('customer_id, push_token')
          .in('customer_id', chunk)
          .eq('is_active', true);
        if (error) {
          console.error('[CustomerPush] broadcast token fetch error:', error.message);
        } else {
          tokenRows = tokenRows.concat(data || []);
        }
      }
    } catch (err) {
      console.error('[CustomerPush] broadcast token fetch unexpected:', err.message);
    }

    // Deduplicate tokens (a customer could theoretically register the same FCM
    // token twice if the upsert race-conditions) and compute coverage counts.
    const { tokens, deviceCount, customersWithDevices } = dedupeTokenRows(tokenRows);

    console.log(
      `[CustomerPush] broadcast ${broadcastId}: customers=${customerIds.length} ` +
      `customersWithDevices=${customersWithDevices} devices=${deviceCount}`
    );

    if (deviceCount === 0) {
      return {
        customerCount: customerIds.length,
        customersWithDevices: 0,
        deviceCount: 0,
        successCount: 0,
        failureCount: 0,
      };
    }

    // ── Step 3: push all tokens (FCM V1 for native tokens, Expo fallback for legacy) ──
    let successCount = 0;
    let failureCount = 0;
    let invalidRemoved = 0;
    let retryableFailures = 0;
    let authFailures = 0;
    const sa = loadCustomerServiceAccount();
    const pushData = { type: 'admin_broadcast', broadcastId };

    const fcmTokens  = tokens.filter(t => !isExpoToken(t));
    const expoTokens = tokens.filter(t =>  isExpoToken(t));

    if (fcmTokens.length > 0 && !sa) {
      // Tokens exist but the service account is missing/misconfigured — every
      // send would fail. Surface this as an auth failure instead of silently
      // counting zeros, and NEVER deactivate the tokens.
      console.error('[CustomerPush] FCM service account unavailable — cannot deliver to', fcmTokens.length, 'device(s)');
      failureCount += fcmTokens.length;
      authFailures += fcmTokens.length;
    }

    // FCM V1 — native FCM registration tokens
    if (sa && fcmTokens.length > 0) {
      const results = [];
      for (const token of fcmTokens) {
        results.push(await sendFcmMessage(sa, token, title, body, pushData));
      }
      const s = summarizeResults(results);
      successCount      += s.successCount;
      failureCount      += s.failureCount;
      invalidRemoved    += s.invalidRemoved;
      retryableFailures += s.retryableFailures;
      authFailures      += s.authFailures;

      // Deactivate ONLY tokens FCM confirmed as unregistered.
      const invalidTokens = fcmTokens.filter((_, i) => results[i] && results[i].deactivate);
      if (invalidTokens.length > 0) await deactivateTokens(supabase, invalidTokens);
      console.log(
        `[CustomerPush] FCM V1 broadcast: success=${s.successCount} failed=${s.failureCount}/${fcmTokens.length} ` +
        `invalidRemoved=${s.invalidRemoved} retryable=${s.retryableFailures} auth=${s.authFailures}`
      );
    }

    // Expo Push Service — legacy ExponentPushToken tokens (backwards compat)
    if (expoTokens.length > 0) {
      const PUSH_BATCH = 100;
      for (let i = 0; i < expoTokens.length; i += PUSH_BATCH) {
        const batchTokens = expoTokens.slice(i, i + PUSH_BATCH);
        const messages = batchTokens.map(token => ({
          to: token, title, body,
          data: pushData, sound: 'default', priority: 'high', channelId: 'niva_orders',
        }));
        try {
          const response = await fetch('https://exp.host/--/api/v2/push/send', {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Accept-Encoding': 'gzip, deflate', 'Content-Type': 'application/json' },
            body: JSON.stringify(messages),
          });
          if (!response.ok) { failureCount += batchTokens.length; continue; }
          const result  = await response.json();
          const results = result.data || [];
          const invalid = [];
          results.forEach((r, idx) => {
            if (r.status === 'ok') successCount++;
            else {
              failureCount++;
              const errCode = (r.details || {}).error;
              if (errCode === 'DeviceNotRegistered' || errCode === 'InvalidCredentials') {
                invalid.push(batchTokens[idx]);
              }
            }
          });
          if (invalid.length > 0) await deactivateTokens(supabase, invalid);
        } catch (err) {
          console.error('[CustomerPush] broadcast expo batch error:', err.message);
          failureCount += batchTokens.length;
        }
      }
    }

    console.log(
      `[CustomerPush] broadcast ${broadcastId}: customers=${customerIds.length} ` +
      `customersWithDevices=${customersWithDevices} devices=${deviceCount} ` +
      `success=${successCount} failed=${failureCount} invalidRemoved=${invalidRemoved} ` +
      `retryable=${retryableFailures} auth=${authFailures}`
    );

    return {
      customerCount: customerIds.length,
      customersWithDevices,
      deviceCount,
      successCount,
      failureCount,
      invalidRemoved,
      retryableFailures,
      authFailures,
    };
  },
};
