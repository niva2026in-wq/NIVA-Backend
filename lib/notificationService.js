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
 * Sends notifications to:
 *   - Restaurant owner (from restaurants.owner_email)
 *   - Partner group (from partners.email where gender matches) — only for room delivery
 */
async function notifyNivaFoodsOrderPlaced(order) {
  if (!order || !order.id) return;

  try {
    const orderId = order.id;
    const orderNumber = order.order_number || String(orderId).slice(0, 8).toUpperCase();
    const restaurantId = order.restaurant_id;
    const deliveryType = order.delivery_type;
    const hostelType = order.hostel_type;
    const items = typeof order.items === 'string' ? JSON.parse(order.items) : (order.items || []);

    // 1. Restaurant notification
    if (restaurantId) {
      const restaurantEmail = await getRestaurantEmail(restaurantId);
      if (restaurantEmail) {
        const html = generateEmailHTML('restaurant_new_order', {
          orderNumber,
          customerName: order.customer_name,
          customerPhone: order.customer_phone,
          deliveryAddress: order.customer_college,
          deliveryType,
          hostelType,
          hostelName: order.hostel_name,
          roomNumber: order.room_number,
          items,
          totalAmount: order.total_amount,
          paymentMethod: order.payment_method
        });

        await sendNotificationEmail(
          orderId, 'restaurant_new_order', restaurantEmail, 'restaurant',
          `New NIVA Foods Order Received - #${orderNumber} | NIVA`, html
        );
      }
    }

    // 2. Partner notification (only for room delivery)
    if (deliveryType === 'room' && hostelType) {
      const partnerEmails = await getPartnerEmailsByGender(hostelType);
      if (partnerEmails.length > 0) {
        const html = generateEmailHTML('partner_new_room_delivery', {
          orderNumber,
          customerName: order.customer_name,
          deliveryAddress: order.customer_college,
          hostelName: order.hostel_name,
          roomNumber: order.room_number,
          items,
          totalAmount: order.total_amount,
          orderType: 'NIVA Foods Room Delivery'
        });

        await sendToMultipleRecipients(
          orderId, 'partner_new_order', partnerEmails, 'partner',
          `New NIVA Foods Room Delivery - #${orderNumber} | NIVA`, html
        );
      }
    }
  } catch (err) {
    console.error('[NotificationService] notifyNivaFoodsOrderPlaced error:', err.message);
  }
}

// ─── NIVA Deliveries Order Placed ─────────────────────────────────────────────

/**
 * Called after a NIVA Deliveries (external room delivery) order is created.
 * Sends notifications to partner group (from partners.email where gender matches).
 */
async function notifyNivaDeliveriesOrderPlaced(order) {
  if (!order || !order.id) return;

  try {
    const orderId = order.id;
    const orderNumber = order.order_number || String(orderId).slice(0, 8).toUpperCase();
    const hostelType = order.hostel_type;
    const items = typeof order.items === 'string' ? JSON.parse(order.items) : (order.items || []);

    if (!hostelType) return;

    const partnerEmails = await getPartnerEmailsByGender(hostelType);
    if (partnerEmails.length > 0) {
      const html = generateEmailHTML('partner_new_niva_delivery', {
        orderNumber,
        customerName: order.customer_name,
        deliveryAddress: order.customer_college,
        hostelName: order.hostel_name,
        roomNumber: order.room_number,
        items,
        totalAmount: order.total_amount,
        vendorPlatform: order.vendor_platform || 'External',
        numberOfPackets: order.number_of_packets
      });

      await sendToMultipleRecipients(
        orderId, 'partner_new_order', partnerEmails, 'partner',
        `New NIVA Delivery - #${orderNumber} | NIVA`, html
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
 * PER RULE: Notifies ONLY the assigned partner (or gender group if unassigned).
 * Does NOT email the restaurant back — they triggered this action themselves.
 * Does NOT email admin.
 */
async function notifyArrivedAtCampus(order) {
  if (!order || !order.id) return;
  try {
    const orderId = order.id;
    const orderNumber = order.order_number || String(orderId).slice(0, 8).toUpperCase();
    const hostelType = order.hostel_type;
    const assignedPartnerId = order.assigned_partner_id;

    // Notify partner ONLY — specific partner if assigned, otherwise gender group
    if (assignedPartnerId) {
      const partnerEmail = await getAssignedPartnerEmail(assignedPartnerId);
      if (partnerEmail) {
        const html = generateEmailHTML('partner_restaurant_arrived', {
          orderNumber,
          customerName: order.customer_name,
          deliveryAddress: order.customer_college,
          hostelName: order.hostel_name,
          roomNumber: order.room_number,
          totalAmount: order.total_amount
        });

        await sendNotificationEmail(
          orderId, 'partner_arrived_campus', partnerEmail, 'partner',
          `Restaurant Arrived at Campus - #${orderNumber} | NIVA`, html
        );
      }
    } else if (hostelType) {
      const partnerEmails = await getPartnerEmailsByGender(hostelType);
      if (partnerEmails.length > 0) {
        const html = generateEmailHTML('partner_restaurant_arrived', {
          orderNumber,
          customerName: order.customer_name,
          deliveryAddress: order.customer_college,
          hostelName: order.hostel_name,
          roomNumber: order.room_number,
          totalAmount: order.total_amount
        });

        await sendToMultipleRecipients(
          orderId, 'partner_arrived_campus', partnerEmails, 'partner',
          `Restaurant Arrived at Campus - #${orderNumber} | NIVA`, html
        );
      }
    }
  } catch (err) {
    console.error('[NotificationService] notifyArrivedAtCampus error:', err.message);
  }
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
