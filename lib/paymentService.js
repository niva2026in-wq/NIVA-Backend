/**
 * Shared payment logic — used by webhook (source of truth) and verify (backup).
 */
const crypto = require('crypto');
const { getSupabase } = require('./supabase');
const { resolveRestaurantFromItems, resolveOrderStatusAndDeliveryType } = require('./orderRestaurantResolver');
const { generateOrderNumber } = require('./orderNumberService');
const { recordRedemption } = require('./couponRedemption');
const { settleHold, generateRewardForOrder } = require('./walletService');

function safeCompareHex(a, b) {
  try {
    if (!a || !b) return false;
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return a === b;
  }
}

/** Razorpay Checkout success signature: HMAC(order_id|payment_id, key_secret) */
function verifyCheckoutSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, keySecret) {
  const body = `${razorpayOrderId}|${razorpayPaymentId}`;
  const expected = crypto.createHmac('sha256', keySecret).update(body).digest('hex');
  return safeCompareHex(expected, razorpaySignature);
}

/** Razorpay webhook signature: HMAC(raw_body, webhook_secret) */
function verifyWebhookSignature(rawBody, receivedSignature, webhookSecret) {
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex');
  return safeCompareHex(receivedSignature, expected);
}

async function getOrderByPaymentId(paymentId) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('orders')
    .select('*')
    .eq('payment_id', paymentId)
    .maybeSingle();

  if (error) {
    console.error('[PAYMENT] getOrderByPaymentId error:', error.message);
    throw error;
  }
  return data;
}

/** Wait for webhook to finish creating the order (frontend backup path). */
async function waitForOrderByPaymentId(paymentId, { attempts = 3, delayMs = 800 } = {}) {
  for (let i = 1; i <= attempts; i++) {
    const order = await getOrderByPaymentId(paymentId);
    if (order) {
      console.log(`[PAYMENT] Order found on poll attempt ${i}: ${order.id}`);
      return order;
    }
    if (i < attempts) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return null;
}

async function insertOrderWithFallback(supabase, orderRecord) {
  const { data: saved, error: err1 } = await supabase
    .from('orders')
    .insert([orderRecord])
    .select()
    .single();

  if (!err1) return { data: saved, error: null, duplicate: false };

  console.error('[PAYMENT] Full insert failed:', err1.message, '| code:', err1.code);

  if (err1.code === '23505') {
    const { data: existing } = await supabase
      .from('orders')
      .select('*')
      .eq('payment_id', orderRecord.payment_id)
      .maybeSingle();
    if (existing) {
      return { data: existing, error: null, duplicate: true };
    }
  }

  // Slot capacity guard (trg_orders_slot_guard) rejected this scheduled order
  // because the slot is full / inactive / already started. Do NOT fall back to a
  // reduced-column insert — that would drop the slot fields and bypass capacity.
  // Surface the error so the caller treats it like any post-capture save failure.
  if (err1.code === '23514' || /SLOT_UNAVAILABLE_OR_FULL/.test(err1.message || '')) {
    return { data: null, error: err1, duplicate: false, slotUnavailable: true };
  }

  const minimalRecord = {
    customer_id: orderRecord.customer_id,
    customer_name: orderRecord.customer_name || 'Customer',
    customer_email: orderRecord.customer_email || '',
    customer_phone: orderRecord.customer_phone || '',
    customer_college: orderRecord.customer_college || '',
    items: orderRecord.items,
    total_amount: orderRecord.total_amount,
    status: orderRecord.status || 'placed',
    order_date: orderRecord.order_date || new Date().toISOString(),
    placed_at: orderRecord.placed_at || new Date().toISOString(),
    payment_id: orderRecord.payment_id,
    // Preserve the authoritative payment method resolved by the caller
    // (COD orders must stay 'cod' even on the reduced-column fallback path).
    payment_method: orderRecord.payment_method || 'razorpay',
    razorpay_order_id: orderRecord.razorpay_order_id,
    restaurant_id: orderRecord.restaurant_id || null,
    delivery_type: orderRecord.delivery_type || 'normal',
    order_number: orderRecord.order_number || null,
  };

  const { data: saved2, error: err2 } = await supabase
    .from('orders')
    .insert([minimalRecord])
    .select()
    .single();

  if (!err2) {
    console.warn('[PAYMENT] Minimal insert succeeded — run CRITICAL_MIGRATION.sql for full columns');
    return { data: saved2, error: null, duplicate: false };
  }

  const bareMinimum = {
    items: orderRecord.items,
    total_amount: orderRecord.total_amount,
    status: 'placed',
    payment_id: orderRecord.payment_id,
    payment_method: orderRecord.payment_method || 'razorpay',
    // Preserve the delivery type even on the most degraded insert path so a
    // Block order is never silently downgraded to 'normal' (which would both
    // mislabel it and hide it from the partner block-delivery feed).
    // delivery_type is an original column, always present.
    delivery_type: orderRecord.delivery_type || 'normal',
  };

  const { data: saved3, error: err3 } = await supabase
    .from('orders')
    .insert([bareMinimum])
    .select()
    .single();

  return { data: saved3, error: err3, duplicate: false };
}

/**
 * Create order from pending_orders — idempotent by payment_id.
 * Called from webhook (primary) and verify backup (if webhook is slow).
 */
async function createOrderFromCapturedPayment({
  paymentId,
  razorpayOrderId,
  paidPaise,
  source = 'webhook',
}) {
  const supabase = getSupabase();
  const logPrefix = source === 'webhook' ? '[WEBHOOK]' : '[VERIFY]';

  const existing = await getOrderByPaymentId(paymentId);
  if (existing) {
    console.log(`${logPrefix} Order already exists: ${existing.id}`);
    return { order: existing, created: false, duplicate: true };
  }

  const { data: pending, error: pendingErr } = await supabase
    .from('pending_orders')
    .select('*')
    .eq('razorpay_order_id', razorpayOrderId)
    .maybeSingle();

  if (pendingErr) {
    console.error(`${logPrefix} pending_orders query failed:`, pendingErr.message);
    throw pendingErr;
  }

  if (!pending) {
    console.error(`${logPrefix} No pending_order for razorpay_order_id=${razorpayOrderId}`);
    return { order: null, created: false, error: 'no_pending_order' };
  }

  // NIVA Deliveries COD orders are created by their dedicated verify endpoint
  // (/api/payment/verify-external-room-delivery-cod), which preserves the
  // external-delivery settlement fields. Skip here so the webhook / generic
  // verify never builds a malformed order for them.
  if (pending.payment_type === 'external_cod') {
    console.log(`${logPrefix} Skipping external_cod pending (handled by dedicated endpoint): ${razorpayOrderId}`);
    return { order: null, created: false, skipped: true };
  }

  const expectedPaise = Math.round(Number(pending.final_amount) * 100);
  if (paidPaise !== expectedPaise) {
    console.error(`${logPrefix} Amount mismatch: expected ${expectedPaise}, got ${paidPaise}`);
    await supabase
      .from('pending_orders')
      .update({
        status: 'amount_mismatch',
        actual_paid: paidPaise / 100,
        updated_at: new Date().toISOString(),
      })
      .eq('razorpay_order_id', razorpayOrderId);
    return { order: null, created: false, error: 'amount_mismatch' };
  }

  let cust = {
    customer_name: 'Customer',
    customer_email: '',
    customer_phone: '',
    customer_college: '',
  };

  if (pending.customer_id) {
    const { data: c } = await supabase
      .from('customers')
      .select('name, email, phone, college')
      .eq('id', pending.customer_id)
      .maybeSingle();
    if (c) {
      cust = {
        customer_name: c.name || 'Customer',
        customer_email: c.email || '',
        customer_phone: c.phone || '',
        customer_college: c.college || '',
      };
    }
  }

  // For room deliveries, use the recipient details from the selected address
  // (stored in settlement_breakdown during order creation) so the partner
  // sees the correct delivery recipient, not just the account holder.
  if (pending.delivery_type === 'room' && pending.settlement_breakdown) {
    try {
      const breakdown = typeof pending.settlement_breakdown === 'string'
        ? JSON.parse(pending.settlement_breakdown)
        : pending.settlement_breakdown;
      if (breakdown.recipient_name) cust.customer_name = breakdown.recipient_name;
      if (breakdown.recipient_phone) cust.customer_phone = breakdown.recipient_phone;
      if (breakdown.recipient_college) cust.customer_college = breakdown.recipient_college;
    } catch { /* ignore parse errors */ }
  }

  const items =
    typeof pending.items === 'string' ? pending.items : JSON.stringify(pending.items);

  const coupon = {};
  if (pending.coupon_code) {
    coupon.coupon_code = pending.coupon_code;
    coupon.coupon_discount = pending.discount_amount || 0;
    // Free Room Delivery benefit snapshot — preserved on the order so Admin
    // Order Details can show exactly what was applied, even if the coupon is
    // later edited/disabled.
    coupon.coupon_free_room_delivery = pending.coupon_free_room_delivery === true;
    coupon.coupon_room_discount = parseFloat(pending.coupon_room_discount) || 0;
    coupon.original_room_delivery_charge = pending.original_room_delivery_charge != null
      ? parseFloat(pending.original_room_delivery_charge)
      : (parseFloat(pending.room_delivery_charge) || 0);
    coupon.coupon_waive_gst = pending.coupon_waive_gst === true;
  }

  // Resolve restaurant_id: use value stored in pending_orders (set during create-order),
  // or attempt to resolve from items if not already set
  let restaurantId = pending.restaurant_id || null;
  if (!restaurantId) {
    const parsedItems = typeof pending.items === 'string'
      ? JSON.parse(pending.items)
      : pending.items;
    const { restaurantId: resolved } = await resolveRestaurantFromItems(parsedItems);
    restaurantId = resolved;
  }

  // Determine status and delivery_type for the order
  const { status: orderStatus, deliveryType: orderDeliveryType } =
    resolveOrderStatusAndDeliveryType(pending.delivery_type || 'normal', 'placed');

  // ─── Human-readable order number (e.g. MN247, MR102) ─────────────────────
  // Best-effort: never block order creation if this fails.
  let restaurantRow = null;
  if (restaurantId) {
    const { data: r } = await supabase
      .from('restaurants')
      .select('id, name, restaurant_code')
      .eq('id', restaurantId)
      .maybeSingle();
    restaurantRow = r || null;
  }
  let orderNumber = null;
  try {
    orderNumber = await generateOrderNumber(supabase, {
      restaurant: restaurantRow,
      deliveryType: orderDeliveryType,
    });
    if (orderNumber) {
      console.log(`${logPrefix} Generated order_number: ${orderNumber}`);
    }
  } catch (numErr) {
    console.error(`${logPrefix} order_number generation failed:`, numErr.message);
  }

  // ─── COD advance vs Prepaid ──────────────────────────────────────────────
  // CRITICAL: This function is the shared "source of truth" order creator used
  // by BOTH the Razorpay webhook (payment.captured / order.paid) and the verify
  // backup path. A NIVA Foods COD order also has an ONLINE Razorpay advance
  // payment, so a captured payment does NOT imply the order is prepaid.
  //
  // The pending_orders row records the truth in `payment_type`:
  //   'cod_advance' → this is a COD order (customer paid only the advance online)
  //   anything else → normal prepaid order
  //
  // Previously this always wrote payment_method:'razorpay', so whenever the
  // webhook won the race to create a COD order it was mislabeled PREPAID on the
  // Restaurant / Partner / Admin views and the COD fields were left unset. We
  // now branch on payment_type and preserve the COD semantics identically to
  // the /api/payment/verify-foods-cod-advance endpoint.
  const isCodAdvance = pending.payment_type === 'cod_advance';

  // Prepaid: food_amount = food bill (original_amount − coupon discount), which
  // EXCLUDES the 2% GST and room delivery charge added to total_amount.
  // COD: pending.food_amount already holds the full food order value; the online
  // advance (pending.cod_tax) is NIVA's fee, not part of the food bill.
  const foodAmount = isCodAdvance
    ? (parseFloat(pending.food_amount) || 0)
    : Math.max(
        (parseFloat(pending.original_amount) || 0) - (parseFloat(pending.discount_amount) || 0),
        0
      );

  // COD advance amount (Rs.9 or 3%) — stored in pending_orders.cod_tax at initiate.
  const codAdvanceAmount = parseFloat(pending.cod_tax) || 0;

  const orderRecord = {
    vendor_id: pending.vendor_id || 'niva-fastfoods',
    vendor_name: pending.vendor_name || null,
    customer_id: pending.customer_id || null,
    ...cust,
    items,
    // total_amount = what Razorpay actually collected online.
    //   Prepaid → full order amount. COD → advance + optional room delivery fee.
    // In both cases this equals pending.final_amount.
    total_amount: pending.final_amount,
    food_amount: foodAmount,        // food-only value — excludes GST (2%) and delivery fee
    status: orderStatus,
    order_date: new Date().toISOString(),
    placed_at: new Date().toISOString(),
    payment_id: paymentId,
    // Authoritative payment method — 'cod' for COD advance orders, else 'razorpay'.
    payment_method: isCodAdvance ? 'cod' : 'razorpay',
    razorpay_order_id: razorpayOrderId,
    delivery_slot: pending.delivery_slot || null,
    delivery_date: pending.delivery_date || null,
    delivery_mode: pending.delivery_mode || null,
    // Slot delivery (additive; null for Available-Now/legacy). The DB trigger
    // trg_orders_slot_guard reserves capacity + fills the slot snapshot when
    // order_mode='scheduled' and slot_instance_id is present.
    order_mode: pending.order_mode || null,
    slot_instance_id: pending.slot_instance_id || null,
    delivery_type: orderDeliveryType,
    hostel_type: pending.hostel_type || null,
    hostel_name: pending.hostel_name || null,
    room_number: pending.room_number || null,
    number_of_packets: pending.number_of_packets || null,
    vendor_platform: pending.vendor_platform || null,
    room_delivery_charge: pending.room_delivery_charge || 0,
    // New pricing breakdown (Nov 2026 rate change) — carried through from the
    // pending_orders row written at create-order / external-room-delivery time.
    // Historical pending_orders rows predating migration 020 won't have these
    // columns; the || 0 / || 'legacy_v1' fallbacks keep that path working.
    prepaid_percent_charge: parseFloat(pending.prepaid_percent_charge) || 0,
    platform_fee: parseFloat(pending.platform_fee) || 0,
    cod_percent_charge: parseFloat(pending.cod_percent_charge) || 0,
    pricing_version: pending.pricing_version || 'legacy_v1',
    // Block Delivery + charge snapshot (migration 023). Carried through from the
    // pending_orders row written at create-order time. Defaults (null / 0) leave
    // the existing Room / Normal flows completely untouched. This is the
    // immutable per-order snapshot: future config edits never recompute it.
    delivery_block: pending.delivery_block || null,
    block_delivery_charge: parseFloat(pending.block_delivery_charge) || 0,
    gst_amount: parseFloat(pending.gst_amount) || 0,
    gst_percent: parseFloat(pending.gst_percent) || 0,
    handling_charge: parseFloat(pending.handling_charge) || 0,
    college_id: pending.college_id || null,
    charge_config_version: pending.charge_config_version != null ? parseInt(pending.charge_config_version, 10) : null,
    // Promotional wallet redeemed on this (prepaid) order. Reduces total_amount
    // (what NIVA collected online) only — food_amount and settlements untouched.
    // Only set when actually used so the orders.wallet_redeem column (added in
    // migration 021) is never referenced on the normal no-wallet path.
    ...(Number(pending.wallet_redeem) > 0 ? { wallet_redeem: parseFloat(pending.wallet_redeem) } : {}),
    restaurant_id: restaurantId,
    order_number: orderNumber,
    webhook_verified: source === 'webhook',
    // COD-specific fields — only set for COD orders so prepaid rows are untouched.
    //   cod_advance          = amount already paid online (do NOT collect again)
    //   cod_tax              = same value (reuses existing analytics column)
    //   remaining_to_collect = full food value the partner collects at the door
    //                          (the advance is NIVA's fee, not a deduction)
    ...(isCodAdvance
      ? {
          cod_advance: codAdvanceAmount,
          cod_tax: codAdvanceAmount,
          remaining_to_collect: foodAmount,
        }
      : {}),
    ...coupon,
  };

  const { data: raceCheck } = await supabase
    .from('orders')
    .select('id')
    .eq('payment_id', paymentId)
    .maybeSingle();

  if (raceCheck) {
    const full = await getOrderByPaymentId(paymentId);
    return { order: full, created: false, duplicate: true };
  }

  const { data: saved, error: insertErr, duplicate } = await insertOrderWithFallback(
    supabase,
    orderRecord
  );

  if (insertErr) {
    console.error(`${logPrefix} ALL INSERT ATTEMPTS FAILED:`, insertErr.message);
    throw insertErr;
  }

  // Record coupon redemption + bump usage once per order+coupon (idempotent).
  if (saved && saved.coupon_code) {
    try {
      await recordRedemption(supabase, saved);
    } catch (redErr) {
      console.warn(`${logPrefix} recordRedemption failed (non-fatal):`, redErr.message);
    }
  }

  // Settle the wallet hold into a committed DEBIT — ONCE per order, idempotent
  // across webhook/verify/recover retries (the hold flips to 'captured' so any
  // second call is a no-op). Only runs when wallet was actually redeemed; never
  // throws into the order-creation flow.
  if (saved && Number(pending.wallet_redeem) > 0) {
    try {
      await settleHold(supabase, { razorpayOrderId, orderId: saved.id });
    } catch (wErr) {
      console.warn(`${logPrefix} wallet settle failed (non-fatal):`, wErr.message);
    }
  }

  // Generate this order's scratch card so it is available immediately after
  // placement. The reward is only CREDITED once the order is delivered (and
  // voided if cancelled), so this never pays out for a cancelled/failed order.
  // Idempotent per order_id; never throws into order creation.
  if (saved) {
    try {
      await generateRewardForOrder(supabase, saved);
    } catch (rwErr) {
      console.warn(`${logPrefix} reward generation failed (non-fatal):`, rwErr.message);
    }
  }

  await supabase
    .from('pending_orders')
    .update({
      status: 'paid',
      payment_id: paymentId,
      updated_at: new Date().toISOString(),
    })
    .eq('razorpay_order_id', razorpayOrderId);

  console.log(`${logPrefix} Order ${duplicate ? 'duplicate' : 'created'}: ${saved.id}`);
  return { order: saved, created: !duplicate, duplicate: !!duplicate };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  safeCompareHex,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  getOrderByPaymentId,
  waitForOrderByPaymentId,
  createOrderFromCapturedPayment,
  insertOrderWithFallback,
  sleep,
};
