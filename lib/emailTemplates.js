/**
 * Email Templates Module
 *
 * Centralized, reusable email templates for NIVA notification system.
 * All templates share a common layout with:
 *   - NIVA logo/header (black/white theme)
 *   - Content section
 *   - Social media footer (Instagram + WhatsApp Channel)
 *   - Support contact
 *
 * Design: Clean, professional, mobile-friendly, NIVA black-and-white branding.
 */

// ─── NIVA Email Footer with Social Links ──────────────────────────────────────

function getNivaEmailFooter() {
  const uniqueId = Date.now() + '-' + Math.random().toString(36).substr(2, 9);
  return `
    <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #E5E7EB;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="text-align: center;">
        <tr>
          <td style="padding: 15px 0;">
            <p style="margin: 0 0 12px 0; font-size: 14px; color: #6B7280; font-weight: 600;">NIVA</p>
            <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 auto;">
              <tr>
                <td style="padding: 0 12px;">
                  <a href="https://www.instagram.com/niva2026.in/" style="text-decoration: none; display: inline-block;">
                    <img src="https://cdn-icons-png.flaticon.com/32/174/174855.png" alt="Instagram" width="24" height="24" style="display: block; border: 0;" />
                  </a>
                </td>
                <td style="padding: 0 12px;">
                  <a href="https://whatsapp.com/channel/0029VbCQhdxId7nKq0tZEf3v" style="text-decoration: none; display: inline-block;">
                    <img src="https://cdn-icons-png.flaticon.com/32/733/733585.png" alt="WhatsApp" width="24" height="24" style="display: block; border: 0;" />
                  </a>
                </td>
              </tr>
            </table>
            <p style="margin: 12px 0 4px 0; font-size: 12px; color: #9CA3AF;">
              <a href="https://www.instagram.com/niva2026.in/" style="color: #6B7280; text-decoration: none;">Instagram</a>
              &nbsp;&nbsp;·&nbsp;&nbsp;
              <a href="https://whatsapp.com/channel/0029VbCQhdxId7nKq0tZEf3v" style="color: #6B7280; text-decoration: none;">WhatsApp Channel</a>
            </p>
            <p style="margin: 8px 0 0 0; font-size: 12px; color: #9CA3AF;">
              For any other queries: <strong style="color: #374151;">8332929646</strong>
            </p>
          </td>
        </tr>
      </table>
    </div>
    <div style="display:none;font-size:0;line-height:0;max-height:0;overflow:hidden;opacity:0;">&#847; &#847; &#847; ${uniqueId}</div>`;
}

// ─── Base Email Wrapper ───────────────────────────────────────────────────────

function wrapEmail(headerSubtitle, bodyContent) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #1F2937; margin: 0; padding: 0; background-color: #F9FAFB;">
  <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
    <div style="background: #000000; color: #FFFFFF; padding: 28px 30px; text-align: center; border-radius: 12px 12px 0 0;">
      <h1 style="margin: 0; font-size: 26px; font-weight: 700; letter-spacing: 1px;">NIVA</h1>
      ${headerSubtitle ? `<p style="margin: 6px 0 0 0; font-size: 13px; color: #D1D5DB; font-weight: 400;">${headerSubtitle}</p>` : ''}
    </div>
    <div style="background: #FFFFFF; padding: 30px; border: 1px solid #E5E7EB; border-top: none; border-radius: 0 0 12px 12px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
      ${bodyContent}
      ${getNivaEmailFooter()}
    </div>
  </div>
</body>
</html>`;
}

// ─── Helper: Render Items Table ───────────────────────────────────────────────

function renderItems(items) {
  if (!items || !Array.isArray(items) || items.length === 0) return '';
  return items.map(item => `
    <div style="padding: 10px 0; border-bottom: 1px solid #F3F4F6;">
      <strong style="color: #111827;">${item.name || 'Item'}</strong>${item.type ? ` <span style="color: #6B7280; font-size: 12px;">(${item.type})</span>` : ''}
      <br><span style="color: #6B7280; font-size: 13px;">Qty: ${item.quantity || 1} · ₹${item.price || 0}</span>
    </div>
  `).join('');
}

// ─── Template: Restaurant New Order ───────────────────────────────────────────

function restaurantNewOrder(data) {
  const deliveryInfo = data.deliveryType === 'room'
    ? `<p style="margin: 4px 0;"><strong>Delivery:</strong> Room Delivery — ${data.hostelName || ''}${data.roomNumber ? ', Room ' + data.roomNumber : ''}</p>`
    : `<p style="margin: 4px 0;"><strong>Delivery:</strong> Normal Delivery</p>`;

  return wrapEmail('New Order Received', `
    <p style="margin: 0 0 16px 0; font-size: 15px;">A new NIVA Foods order has been placed and needs your attention.</p>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0; border-left: 4px solid #000000;">
      <p style="margin: 0 0 4px 0; font-size: 13px; color: #6B7280; text-transform: uppercase; letter-spacing: 0.5px;">Order ID</p>
      <p style="margin: 0; font-size: 18px; font-weight: 700;">#${data.orderNumber}</p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0;">
      <p style="margin: 0 0 4px 0;"><strong>Customer:</strong> ${data.customerName || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Phone:</strong> ${data.customerPhone || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Address:</strong> ${data.deliveryAddress || 'N/A'}</p>
      ${deliveryInfo}
      <p style="margin: 4px 0;"><strong>Payment:</strong> ${data.paymentMethod || 'Online'}</p>
      <p style="margin: 8px 0 0 0; font-size: 16px;"><strong>Total: ₹${data.totalAmount || 0}</strong></p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0;">
      <p style="margin: 0 0 10px 0; font-weight: 600; color: #111827;">Items Ordered</p>
      ${renderItems(data.items)}
    </div>

    <p style="margin: 16px 0 0 0; color: #374151; font-weight: 500;">Please accept this order from your restaurant portal.</p>
  `);
}

// ─── Template: Restaurant Order Accepted ──────────────────────────────────────

function restaurantOrderAccepted(data) {
  return wrapEmail('Order Accepted', `
    <p style="margin: 0 0 16px 0;">Order <strong>#${data.orderNumber}</strong> has been accepted and is now being prepared.</p>

    <div style="background: #F0FDF4; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 4px solid #16A34A;">
      <p style="margin: 0; font-weight: 600; color: #166534;">✓ Order Confirmed</p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 16px; margin: 16px 0;">
      <p style="margin: 0;"><strong>Customer:</strong> ${data.customerName || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Total:</strong> ₹${data.totalAmount || 0}</p>
    </div>
  `);
}

// ─── Template: Restaurant Order Prepared ──────────────────────────────────────

function restaurantOrderPrepared(data) {
  return wrapEmail('Order Prepared', `
    <p style="margin: 0 0 16px 0;">Order <strong>#${data.orderNumber}</strong> has been marked as prepared.</p>

    <div style="background: #FEF3C7; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 4px solid #D97706;">
      <p style="margin: 0; font-weight: 600; color: #92400E;">Order is ready — please head to campus for delivery.</p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 16px; margin: 16px 0;">
      <p style="margin: 0;"><strong>Order ID:</strong> #${data.orderNumber}</p>
      <p style="margin: 4px 0;"><strong>Customer:</strong> ${data.customerName || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Total:</strong> ₹${data.totalAmount || 0}</p>
    </div>
  `);
}

// ─── Template: Restaurant Arrived at Campus ───────────────────────────────────

function restaurantArrivedCampus(data) {
  return wrapEmail('Arrived at Campus', `
    <p style="margin: 0 0 16px 0;">Order <strong>#${data.orderNumber}</strong> — you have arrived at campus.</p>

    <div style="background: #EFF6FF; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 4px solid #2563EB;">
      <p style="margin: 0; font-weight: 600; color: #1E40AF;">The delivery partner will now pick up the order.</p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 16px; margin: 16px 0;">
      <p style="margin: 0;"><strong>Order ID:</strong> #${data.orderNumber}</p>
      <p style="margin: 4px 0;"><strong>Customer:</strong> ${data.customerName || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Total:</strong> ₹${data.totalAmount || 0}</p>
    </div>
  `);
}

// ─── Template: Partner New Room Delivery ──────────────────────────────────────

function partnerNewRoomDelivery(data) {
  return wrapEmail(data.orderType || 'New Room Delivery', `
    <p style="margin: 0 0 16px 0;">A new room delivery order is available. Please accept the order.</p>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0; border-left: 4px solid #000000;">
      <p style="margin: 0 0 4px 0; font-size: 13px; color: #6B7280; text-transform: uppercase; letter-spacing: 0.5px;">Order ID</p>
      <p style="margin: 0; font-size: 18px; font-weight: 700;">#${data.orderNumber}</p>
    </div>

    <div style="background: #D1FAE5; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 4px solid #059669;">
      <p style="margin: 0; font-weight: 600; color: #065F46;">Please accept the order from your partner dashboard.</p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0;">
      <p style="margin: 0 0 4px 0;"><strong>Customer:</strong> ${data.customerName || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Delivery:</strong> ${data.hostelName || 'N/A'}${data.roomNumber ? ', Room ' + data.roomNumber : ''}</p>
      <p style="margin: 4px 0;"><strong>Address:</strong> ${data.deliveryAddress || 'N/A'}</p>
      <p style="margin: 8px 0 0 0; font-size: 16px;"><strong>Amount: ₹${data.totalAmount || 0}</strong></p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0;">
      <p style="margin: 0 0 10px 0; font-weight: 600;">Items</p>
      ${renderItems(data.items)}
    </div>
  `);
}

// ─── Template: Partner New NIVA Delivery ──────────────────────────────────────

function partnerNewNivaDelivery(data) {
  return wrapEmail('New NIVA Delivery', `
    <p style="margin: 0 0 16px 0;">A new NIVA Delivery is available. Please accept the delivery.</p>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0; border-left: 4px solid #000000;">
      <p style="margin: 0 0 4px 0; font-size: 13px; color: #6B7280; text-transform: uppercase; letter-spacing: 0.5px;">Order ID</p>
      <p style="margin: 0; font-size: 18px; font-weight: 700;">#${data.orderNumber}</p>
    </div>

    <div style="background: #D1FAE5; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 4px solid #059669;">
      <p style="margin: 0; font-weight: 600; color: #065F46;">Please accept the delivery from your partner dashboard.</p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0;">
      <p style="margin: 0 0 4px 0;"><strong>Customer:</strong> ${data.customerName || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Delivery:</strong> ${data.hostelName || 'N/A'}${data.roomNumber ? ', Room ' + data.roomNumber : ''}</p>
      <p style="margin: 4px 0;"><strong>Platform:</strong> ${data.vendorPlatform || 'External'}</p>
      <p style="margin: 4px 0;"><strong>Packets:</strong> ${data.numberOfPackets || 'N/A'}</p>
      <p style="margin: 8px 0 0 0; font-size: 16px;"><strong>Amount: ₹${data.totalAmount || 0}</strong></p>
    </div>
  `);
}

// ─── Template: Partner Restaurant Arrived ─────────────────────────────────────

function partnerRestaurantArrived(data) {
  return wrapEmail('Restaurant Arrived at Campus', `
    <p style="margin: 0 0 16px 0;">The restaurant has arrived at campus for order <strong>#${data.orderNumber}</strong>.</p>

    <div style="background: #EFF6FF; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 4px solid #2563EB;">
      <p style="margin: 0; font-weight: 600; color: #1E40AF;">Please accept and pick up the order now.</p>
    </div>

    <div style="background: #F9FAFB; border-radius: 8px; padding: 18px; margin: 16px 0;">
      <p style="margin: 0 0 4px 0;"><strong>Order ID:</strong> #${data.orderNumber}</p>
      <p style="margin: 4px 0;"><strong>Customer:</strong> ${data.customerName || 'N/A'}</p>
      <p style="margin: 4px 0;"><strong>Delivery:</strong> ${data.hostelName || 'N/A'}${data.roomNumber ? ', Room ' + data.roomNumber : ''}</p>
      <p style="margin: 4px 0;"><strong>Address:</strong> ${data.deliveryAddress || 'N/A'}</p>
      <p style="margin: 8px 0 0 0; font-size: 16px;"><strong>Amount: ₹${data.totalAmount || 0}</strong></p>
    </div>
  `);
}

// ─── Template Router ──────────────────────────────────────────────────────────

/**
 * Generate HTML for a given template type and data.
 */
function generateEmailHTML(templateType, data) {
  switch (templateType) {
    case 'restaurant_new_order':
      return restaurantNewOrder(data);
    case 'restaurant_order_accepted':
      return restaurantOrderAccepted(data);
    case 'restaurant_order_prepared':
      return restaurantOrderPrepared(data);
    case 'restaurant_arrived_campus':
      return restaurantArrivedCampus(data);
    case 'partner_new_room_delivery':
      return partnerNewRoomDelivery(data);
    case 'partner_new_niva_delivery':
      return partnerNewNivaDelivery(data);
    case 'partner_restaurant_arrived':
      return partnerRestaurantArrived(data);
    default:
      console.warn(`[EmailTemplates] Unknown template type: ${templateType}`);
      return wrapEmail('NIVA Notification', `<p>You have a new notification.</p>`);
  }
}

module.exports = {
  getNivaEmailFooter,
  generateEmailHTML,
  wrapEmail,
  renderItems
};
