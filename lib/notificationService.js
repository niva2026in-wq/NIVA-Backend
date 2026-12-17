/**
 * Notification Service Module
 *
 * Centralized email notification system for NIVA.
 * Routes notifications to the correct recipients based on:
 *   - Order type (NIVA Foods / NIVA Deliveries)
 *   - Delivery type (room / normal)
 *   - Hostel type (boys / girls)
 *   - Restaurant association
 *   - Partner assignment
 *
 * Key principles:
 *   - NO admin emails unless explicitly configured as a recipient
 *   - Emails only go to intended recipients
 *   - Idempotent: same order+event+recipient won't produce duplicates
 *   - Non-blocking: email failures never break order operations
 *   - Backend-triggered: emails sent ONLY after DB state changes succeed
 *
 * Email sources:
 *   - Partner email: stored directly on partners.email
 *   - Restaurant email: stored directly on restaurants.owner_email
 */

const { getTransporter } = require('./emailService');
const { getSupabase } = require('./supabase');
const { generateEmailHTML } = require('./emailTemplates');

// ─── FCM Push Notifications (added for mobile apps) ──────────────────────────
// Non-blocking: push failures never affect email or order operations.
let fcmService;
try {
  fcmService = require('./fcmService');
} catch (e) {
  console.warn('[NotificationService] fcmService not available:', e.message);
}

// Customer push service (Expo Push Service for NIVA customer app)
let customerPushService;
try {
  customerPushService = require('./customerPushService');
} catch (e) {
  console.warn('[NotificationService] customerPushService not available:', e.message);
}

// ─── Recipient Resolution ─────────────────────────────────────────────────────

/**
 * Get emails of all active partners matching a given gender (boys/girls).
 * Used for new order notifications before a specific partner accepts.
 *
 * @param {'boys'|'girls'} hostelType - The hostel type from the order
 * @returns {Promise<string[]>} Array of partner emails
 */
async function getPartnerEmailsByGender(hostelType) {
  try {
    const supabase = getSupabase();
    const gender = hostelType === 'boys' ? 'male' : 'female';
    const { data, error } = await supabase
      .from('partners')
      .select('email')
      .eq('gender', gender)
      .eq('active', true)
      .eq('is_online', true)
      .not('email', 'is', null);

    if (error) {
      console.error('[NotificationService] Failed to fetch partner emails:', error.message);
      return [];
    }
    return (data || []).map(r => r.email).filter(e => e && e.includes('@'));
  } catch (err) {
    console.error('[NotificationService] getPartnerEmailsByGender error:', err.message);
    return [];
  }
}

/**
 * Get the restaurant owner email from the restaurants table.
 *
 * @param {string} restaurantId - UUID of the restaurant
 * @returns {Promise<string|null>} The owner_email or null
 */
async function getRestaurantEmail(restaurantId) {
  if (!restaurantId) return null;
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('restaurants')
      .select('owner_email')
      .eq('id', restaurantId)
      .single();

    if (error || !data) return null;
    const email = data.owner_email;
    return email && email.includes('@') ? email : null;
  } catch (err) {
    console.error('[NotificationService] getRestaurantEmail error:', err.message);
    return null;
  }
}

/**
 * Get the email of the specific partner who accepted an order.
 *
 * @param {string} assignedPartnerId - UUID of the assigned partner
 * @returns {Promise<string|null>} The partner email or null
 */
async function getAssignedPartnerEmail(assignedPartnerId) {
  if (!assignedPartnerId) return null;
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('partners')
      .select('email')
      .eq('id', assignedPartnerId)
      .single();

    if (error || !data) return null;
    const email = data.email;
    return email && email.includes('@') ? email : null;
  } catch (err) {
    console.error('[NotificationService] getAssignedPartnerEmail error:', err.message);
    return null;
  }
}

// ─── Idempotency Check ────────────────────────────────────────────────────────

/**
 * Check if a notification has already been sent for this order+event+recipient.
 * If not, record it and return true (proceed to send).
 * If yes, return false (skip sending).
 */
async function canSendNotification(orderId, eventType, recipient) {
  if (!orderId || !eventType || !recipient) return false;
  try {
    const supabase = getSupabase();
    const { error } = await supabase
      .from('email_notifications_log')
      .insert({
        order_id: orderId,
        event_type: eventType,
        recipient: recipient,
        recipient_type: 'pending',
        status: 'sent'
      });

    if (error) {
      if (error.code === '23505') {
        console.log(`[NotificationService] Skipping duplicate: ${eventType} to ${recipient} for order ${orderId}`);
        return false;
      }
      console.error('[NotificationService] canSendNotification insert error:', error.message);
      return true;
    }
    return true;
  } catch (err) {
    console.error('[NotificationService] canSendNotification error:', err.message);
    return true;
  }
}

/**
 * Log a failed notification attempt.
 */
async function logNotificationFailure(orderId, eventType, recipient, recipientType, errorMessage) {
  try {
    const supabase = getSupabase();
    await supabase
      .from('email_notifications_log')
      .upsert({
        order_id: orderId,
        event_type: eventType,
        recipient: recipient,
        recipient_type: recipientType,
        status: 'failed',
        error_message: errorMessage
      }, { onConflict: 'order_id,event_type,recipient' });
  } catch (err) {
    console.error('[NotificationService] logNotificationFailure error:', err.message);
  }
}

// ─── Email Sending (with idempotency) ─────────────────────────────────────────

/**
 * Send an email to a single recipient with idempotency check.
 */
async function sendNotificationEmail(orderId, eventType, recipient, recipientType, subject, html) {
  try {
    const canSend = await canSendNotification(orderId, eventType, recipient);
    if (!canSend) return false;

    const transporter = getTransporter();
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: recipient,
      subject: subject,
      html: html
    });

    console.log(`[NotificationService] ✓ ${eventType} sent to ${recipient} (${recipientType}) for order ${orderId}`);
    return true;
  } catch (err) {
    console.error(`[NotificationService] ✗ ${eventType} failed for ${recipient}:`, err.message);
    await logNotificationFailure(orderId, eventType, recipient, recipientType, err.message);
    return false;
  }
}

/**
 * Send notification to multiple recipients.
 */
async function sendToMultipleRecipients(orderId, eventType, recipients, recipientType, subject, html) {
  if (!recipients || recipients.length === 0) return;
  const results = await Promise.allSettled(
    recipients.map(email =>
      sendNotificationEmail(orderId, eventType, email, recipientType, subject, html)
    )
  );
  const sent = results.filter(r => r.status === 'fulfilled' && r.value === true).length;
  console.log(`[NotificationService] ${eventType}: ${sent}/${recipients.length} emails sent for order ${orderId}`);
}

// ─── NIVA Foods Order Placed ──────────────────────────────────────────────────

/**
 * Called after a NIVA Foods order is successfully created (payment verified).
 * Sends FCM push notifications to restaurant and eligible partners.
 * Also notifies the customer (in-app + push) that their order was placed.
 * NO emails sent to restaurant or partners — only customers receive emails.
 */
async function notifyNivaFoodsOrderPlaced(order) {
  if (!order || !order.id) return;

  try {
    const deliveryType = order.delivery_type;

    // FCM Push only — emails go to customers only, not restaurant or partners.
    if (fcmService) {
      const tasks = [
        fcmService.pushRestaurantNewOrder(order).catch((e) =>
          console.error('[NotificationService] FCM restaurant push failed:', e.message)
        ),
      ];
      if (deliveryType === 'room') {
        tasks.push(
          fcmService.pushPartnerNewDelivery(order).catch((e) =>
            console.error('[NotificationService] FCM partner push failed:', e.message)
          )
        );
      } else if (deliveryType === 'block') {
        tasks.push(
          fcmService.pushPartnerNewBlockDelivery(order).catch((e) =>
            console.error('[NotificationService] FCM partner block push failed:', e.message)
          )
        );
      }
      await Promise.all(tasks);
    }

    // Customer in-app + push notification for order placed
    // Idempotent: the unique constraint on (customer_id, order_id, type)
    // prevents duplicates if this function is called more than once per order.
    if (customerPushService && order.customer_id) {
      await customerPushService.notifyCustomerOrderStatus(order, 'placed').catch((e) =>
        console.error('[NotificationService] customer push (placed) failed:', e.message)
      );
    }
  } catch (err) {
    console.error('[NotificationService] notifyNivaFoodsOrderPlaced error:', err.message);
  }
}

// ─── NIVA Deliveries Order Placed ─────────────────────────────────────────────

/**
 * Called after a NIVA Deliveries (external room delivery) order is created.
 * Sends FCM push to eligible partners only.
 * NO emails sent to partners — only customers receive emails.
 */
async function notifyNivaDeliveriesOrderPlaced(order) {
  if (!order || !order.id) return;

  try {
    // FCM Push only — no partner emails. Awaited so the push completes before
    // the serverless function is frozen after responding (see note above).
    if (fcmService) {
      await fcmService.pushPartnerNewDelivery(order).catch((e) =>
        console.error('[NotificationService] FCM partner push (deliveries) failed:', e.message)
      );
    }
  } catch (err) {
    console.error('[NotificationService] notifyNivaDeliveriesOrderPlaced error:', err.message);
  }
}

// ─── Restaurant Status Updates ────────────────────────────────────────────────
//
// Per NIVA notification rules (email optimization):
//   - After the initial order-placed notification, restaurants do NOT receive
//     further routine status-update emails. They manage orders via the portal.
//   - Partners do NOT receive status-update emails.
//   - Only the CUSTOMER receives status update notifications.
//
// The functions below are RETAINED for backward compatibility but have been
// audited to ensure they only send to the correct recipients.

async function notifyRestaurantOrderAccepted(order) {
  // PER RULE: Restaurant already received the new-order email at order placement.
  // Do NOT send another email when restaurant clicks "Accept" — they are already
  // managing the order in the portal. This was the main source of duplicate emails.
  console.log(`[NotificationService] notifyRestaurantOrderAccepted: skipped (restaurant manages via portal) for order ${order?.id}`);
}

async function notifyRestaurantOrderPrepared(order) {
  // PER RULE: Restaurant does not need an email when they themselves mark the order prepared.
  // The customer notification for this status is handled by sendStatusUpdateEmail.
  console.log(`[NotificationService] notifyRestaurantOrderPrepared: skipped (no routine restaurant email) for order ${order?.id}`);
}

/**
 * Restaurant marks order as "Arrived at Campus".
 * PER RULE: NO email notifications sent. Partners are notified via FCM push only.
 * The FCM push is triggered by the realtime subscription in the partner app.
 */
async function notifyArrivedAtCampus(order) {
  // Partners are notified via realtime Supabase subscription and FCM push —
  // not via email. Sending emails to partners is disabled per NIVA rules.
  console.log(`[NotificationService] notifyArrivedAtCampus: FCM handles partner notification for order ${order?.id}`);
}

module.exports = {
  getPartnerEmailsByGender,
  getRestaurantEmail,
  getAssignedPartnerEmail,
  notifyNivaFoodsOrderPlaced,
  notifyNivaDeliveriesOrderPlaced,
  notifyRestaurantOrderAccepted,
  notifyRestaurantOrderPrepared,
  notifyArrivedAtCampus,
  sendNotificationEmail,
  canSendNotification
};
