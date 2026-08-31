/**
 * Email Service Module
 *
 * Provides centralized email transporter configuration and email sending functionality.
 * Used by both index.js (for order placed notifications) and restaurantPortal.js (for status updates).
 *
 * Key features:
 * - Single source of truth for nodemailer transporter configuration
 * - Credential validation at startup
 * - Non-blocking email sending (errors logged but don't throw)
 * - Reusable email template for status update emails
 */

const nodemailer = require('nodemailer');
const { getNivaEmailFooter } = require('./emailTemplates');

/**
 * Validate that EMAIL_USER and EMAIL_PASS environment variables are configured.
 * Called once at server startup in index.js.
 *
 * @throws {Error} If EMAIL_USER or EMAIL_PASS is missing
 */
function validateEmailCredentials() {
  if (!process.env.EMAIL_USER) {
    throw new Error('Email credential missing: EMAIL_USER not configured. Check .env file.');
  }
  if (!process.env.EMAIL_PASS) {
    throw new Error('Email credential missing: EMAIL_PASS not configured. Check .env file.');
  }
}

/**
 * Get the configured nodemailer transporter instance.
 * Creates a fresh transporter on every call so that .env changes
 * take effect after a server restart without stale cached credentials.
 *
 * @returns {Object} Configured nodemailer transporter
 */
function getTransporter() {
  // Validate credentials before creating transporter
  validateEmailCredentials();

  // Always create fresh — reads EMAIL_USER / EMAIL_PASS from process.env at call time.
  // This ensures that if the server is restarted after a .env change, the new
  // credentials are picked up immediately.
  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS
    }
  });
}

/**
 * Send status update email to the CUSTOMER ONLY.
 *
 * Per NIVA notification rules:
 *   - Status updates (taken, prepared, arrived_at_campus, out_for_delivery,
 *     delivered, cancelled) are emailed to the customer only.
 *   - Admin does NOT receive routine order status emails.
 *   - Restaurant does NOT receive status update emails (they manage via portal).
 *   - Partners do NOT receive status update emails (initial order notification
 *     is handled separately by notificationService.js at order-placed time).
 *
 * Non-blocking: errors are logged but don't throw or block the caller.
 *
 * @param {Object} order - Order object with id, customer_name, customer_email
 * @param {string} targetStatus - Status update: 'taken' | 'prepared' | 'arrived_at_campus' | 'out_for_delivery' | 'delivered' | 'cancelled'
 * @returns {Promise<void>} Resolves after email send attempt (or error logged)
 */
async function sendStatusUpdateEmail(order, targetStatus) {
  try {
    if (!order || !order.id) {
      console.error('[EmailService] Invalid order object - missing id');
      return;
    }

    const customerEmail = order.customer_email;

    // Only send to customer — admin and partner are excluded from status update emails
    if (!customerEmail) {
      console.warn('[EmailService] No customer email for order:', order.id, '— skipping status notification');
      return;
    }

    // Status label mapping for display in email
    const statusLabels = {
      taken: 'Order Accepted — Being Prepared',
      prepared: 'Order Prepared',
      arrived_at_campus: 'Arrived at Campus',
      out_for_delivery: 'Out for Delivery',
      delivered: 'Delivered',
      cancelled: 'Cancelled by Restaurant'
    };

    const statusLabel = statusLabels[targetStatus] || targetStatus;
    const subject = `Order Update: ${statusLabel} | NIVA`;
    const html = generateStatusUpdateEmailHTML(order, targetStatus, statusLabel);

    console.log('[EmailService] Sending customer status email for order:', order.id, 'Status:', targetStatus);

    const transporter = getTransporter();

    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: customerEmail,
      subject,
      html
    }).then(result => {
      console.log('[EmailService] Customer status email sent for order', order.id, '- Message ID:', result.messageId);
    }).catch(error => {
      console.error('[EmailService] Customer status email failed for order', order.id + ':', error.message);
      // Don't re-throw — email failure must never block order status update
    });

  } catch (error) {
    // Log error at service level but don't throw — email failures should not block order operations
    console.error('[EmailService] Error in sendStatusUpdateEmail:', error.message);
  }
}

/**
 * Generate HTML content for order status update email.
 *
 * @param {Object} order - Order object with id, customer_name
 * @param {string} targetStatus - Status key
 * @param {string} statusLabel - Human-readable status label
 * @returns {string} HTML email body
 */
function generateStatusUpdateEmailHTML(order, targetStatus, statusLabel) {
  const orderId = String(order.id).slice(0, 8).toUpperCase();
  const customerName = order.customer_name || 'Customer';
  const timestamp = new Date().toLocaleString('en-IN');

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0;">
      <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="background: #000000; color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
          <h2 style="margin: 0; font-size: 24px;">NIVA</h2>
          <p style="margin: 4px 0 0; font-size: 14px;">Order Update: ${statusLabel}</p>
        </div>
        <div style="background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px;">
          <p>Hi <strong>${customerName}</strong>,</p>
          <p>Your order <strong>#${orderId}</strong> status has been updated to <strong>${statusLabel}</strong>.</p>
          
          <div style="background-color: #F3F4F6; padding: 15px; border-radius: 8px; margin: 20px 0;">
            <p style="margin: 0 0 8px 0;"><strong>Order ID:</strong> #${orderId}</p>
            <p style="margin: 0 0 8px 0;"><strong>Status:</strong> ${statusLabel}</p>
            <p style="margin: 0;"><strong>Updated:</strong> ${timestamp}</p>
          </div>
          
          <p style="color: #6b7280; font-size: 13px; margin-top: 20px;">Thank you for ordering with NIVA!</p>
          ${getNivaEmailFooter()}
        </div>
      </div>
    </body>
    </html>
  `;
}

module.exports = {
  validateEmailCredentials,
  getTransporter,
  sendStatusUpdateEmail
};
