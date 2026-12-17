/**
 * Customer Push Notification Service — NIVA Backend
 *
 * Sends push notifications to NIVA customer app devices via the
 * Expo Push Notification Service (https://exp.host/--/api/v2/push/send).
 * Expo routes messages to FCM (Android) and APNs (iOS) automatically,
 * using credentials configured in the EAS project dashboard.
 *
 * Also persists in-app notifications to the customer_notifications table
 * so the in-app notification centre shows them even if push was not received.
 *
 * Key principles:
 *   - Never throws — notification failures MUST NOT block order operations.
 *   - Deduplication via UNIQUE constraint on (customer_id, order_id, type).
 *   - Invalid Expo tokens are deactivated automatically.
 *   - Backend is the ONLY push initiator — never the client.
 *   - Push is sent ONLY after a successfully committed status change.
 */

const { getSupabase } = require('./supabase');

const EXPO_PUSH_API = 'https://exp.host/--/api/v2/push/send';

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
 * Send a batch of Expo push notifications.
 * Automatically handles token deactivation on DeviceNotRegistered errors.
 */
async function sendExpoPushBatch(supabase, tokens, payload) {
  if (!tokens || tokens.length === 0) return;

  const messages = tokens.map(token => ({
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

    // 2. Send push to all active devices
    const tokens = await getCustomerTokens(supabase, customerId);
    if (tokens.length > 0) {
      await sendExpoPushBatch(supabase, tokens, {
        title,
        body,
        data: {
          type:        'order_status',
          orderId:     order.id,
          orderNumber,
          status,
        },
      });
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
   *   2. Fetch all active Expo tokens for those customers.
   *   3. Send Expo push in batches of 100 (Expo's recommended limit).
   *   4. Deactivate any tokens Expo reports as invalid.
   *   5. Return delivery statistics { customerCount, deviceCount, successCount, failureCount }.
   *
   * NEVER throws — broadcast failures must not break the admin request.
   *
   * @param {object} opts
   * @param {string}   opts.broadcastId  — UUID from notification_broadcasts table
   * @param {string[]} opts.customerIds  — Supabase auth UIDs to target
   * @param {string}   opts.title        — Notification title
   * @param {string}   opts.body         — Notification body
   * @returns {Promise<{ customerCount, deviceCount, successCount, failureCount }>}
   */
  async sendBroadcastToCustomers({ broadcastId, customerIds, title, body }) {
    if (!customerIds || customerIds.length === 0) {
      return { customerCount: 0, deviceCount: 0, successCount: 0, failureCount: 0 };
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
    let tokens = [];
    try {
      // Supabase `.in()` supports up to 1000 items; for larger sets, chunk.
      const TOKEN_FETCH_BATCH = 1000;
      for (let i = 0; i < customerIds.length; i += TOKEN_FETCH_BATCH) {
        const chunk = customerIds.slice(i, i + TOKEN_FETCH_BATCH);
        const { data, error } = await supabase
          .from('customer_device_tokens')
          .select('push_token')
          .in('customer_id', chunk)
          .eq('is_active', true);
        if (error) {
          console.error('[CustomerPush] broadcast token fetch error:', error.message);
        } else {
          tokens = tokens.concat((data || []).map(r => r.push_token).filter(Boolean));
        }
      }
    } catch (err) {
      console.error('[CustomerPush] broadcast token fetch unexpected:', err.message);
    }

    const deviceCount = tokens.length;
    if (deviceCount === 0) {
      console.log(`[CustomerPush] broadcast ${broadcastId}: ${customerIds.length} customers, 0 devices`);
      return { customerCount: customerIds.length, deviceCount: 0, successCount: 0, failureCount: 0 };
    }

    // ── Step 3: push in batches of 100 ────────────────────────────────────────
    let successCount = 0;
    let failureCount = 0;
    const PUSH_BATCH = 100;

    for (let i = 0; i < tokens.length; i += PUSH_BATCH) {
      const batchTokens = tokens.slice(i, i + PUSH_BATCH);
      const messages = batchTokens.map(token => ({
        to:        token,
        title,
        body,
        data:      { type: 'admin_broadcast', broadcastId },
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
          console.error('[CustomerPush] broadcast Expo API error:', response.status);
          failureCount += batchTokens.length;
          continue;
        }

        const result  = await response.json();
        const results = result.data || [];
        const invalid = [];

        results.forEach((r, idx) => {
          if (r.status === 'ok') {
            successCount++;
          } else {
            failureCount++;
            const errCode = (r.details || {}).error;
            if (errCode === 'DeviceNotRegistered' || errCode === 'InvalidCredentials') {
              invalid.push(batchTokens[idx]);
            }
          }
        });

        if (invalid.length > 0) {
          await deactivateTokens(supabase, invalid);
        }
      } catch (err) {
        console.error('[CustomerPush] broadcast push batch error:', err.message);
        failureCount += batchTokens.length;
      }
    }

    console.log(
      `[CustomerPush] broadcast ${broadcastId}: customers=${customerIds.length} devices=${deviceCount} ` +
      `success=${successCount} failed=${failureCount}`
    );

    return { customerCount: customerIds.length, deviceCount, successCount, failureCount };
  },
};
