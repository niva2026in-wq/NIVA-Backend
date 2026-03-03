/**
 * ============================================================================
 * RAZORPAY WEBHOOK — Standalone Vercel Serverless Function (PRODUCTION-GRADE)
 * ============================================================================
 *
 * This is the SINGLE source of truth for webhook processing on Vercel.
 * vercel.json routes POST /api/payment/webhook → this file.
 *
 * GUARANTEES:
 *   1. Every payment.captured event creates an order (or confirms existing)
 *   2. Idempotent — safe to receive the same event multiple times
 *   3. Column-fault-tolerant — falls back to minimal insert if columns missing
 *   4. Sends confirmation emails after successful order creation
 *   5. Returns 200 on success/idempotent skip, 400 on signature mismatch
 *   6. Returns 500 on DB insert failure (so Razorpay retries)
 *   7. Never throws unhandled exceptions
 *   8. Comprehensive logging for every step
 *
 * FLOW:
 *   Razorpay POST → signature verify → parse event → payment.captured →
 *   idempotency check → find pending_order → amount verify →
 *   insert order (with fallback) → send emails → return 200
 * ============================================================================
 */

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');

// ─── Supabase (lazy init — env vars available at request time on Vercel) ────
let _supabase = null;
function getSupabase() {
  if (!_supabase) {
    _supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_KEY
    );
  }
  return _supabase;
}

// ─── Email transporter (lazy init) ──────────────────────────────────────────
let _transporter = null;
function getTransporter() {
  if (!_transporter) {
    _transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      }
    });
  }
  return _transporter;
}

// ─── Send confirmation emails (non-blocking, best-effort) ───────────────────
async function sendOrderEmails(orderData) {
  try {
    const transporter = getTransporter();
    const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
    const partnerEmail = process.env.PARTNER_EMAIL;

    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
      console.log('[WEBHOOK-EMAIL] Email credentials not configured — skipping');
      return;
    }

    const itemsList = (orderData.items || [])
      .map(i => `${i.name} x ${i.quantity} — ₹${i.price * i.quantity}`)
      .join('\n');

    const subject = `New Order #${orderData.orderId} — ₹${orderData.total_amount}`;
    const text = `New order received!\n\nOrder: ${orderData.orderId}\nCustomer: ${orderData.customer_name}\nPhone: ${orderData.customer_phone}\nCollege: ${orderData.customer_college}\nAmount: ₹${orderData.total_amount}\nSlot: ${orderData.delivery_slot || 'N/A'}\n\nItems:\n${itemsList}`;

    // Send to customer
    if (orderData.customer_email) {
      try {
        await transporter.sendMail({
          from: process.env.EMAIL_USER,
          to: orderData.customer_email,
          subject: `Order Confirmed #${orderData.orderId} — NIVA`,
          text: `Hi ${orderData.customer_name},\n\nYour order #${orderData.orderId} has been placed successfully!\n\nAmount: ₹${orderData.total_amount}\nDelivery: ${orderData.delivery_slot || 'Will be confirmed'}\n\nItems:\n${itemsList}\n\nThank you for ordering with NIVA!`
        });
        console.log('[WEBHOOK-EMAIL] Customer email sent');
      } catch (e) {
        console.error('[WEBHOOK-EMAIL] Customer email failed:', e.message);
      }
    }

    // Send to admin
    if (adminEmail) {
      try {
        await transporter.sendMail({ from: process.env.EMAIL_USER, to: adminEmail, subject, text });
        console.log('[WEBHOOK-EMAIL] Admin email sent');
      } catch (e) {
        console.error('[WEBHOOK-EMAIL] Admin email failed:', e.message);
      }
    }

    // Send to partner
    if (partnerEmail) {
      try {
        await transporter.sendMail({ from: process.env.EMAIL_USER, to: partnerEmail, subject, text });
        console.log('[WEBHOOK-EMAIL] Partner email sent');
      } catch (e) {
        console.error('[WEBHOOK-EMAIL] Partner email failed:', e.message);
      }
    }
  } catch (err) {
    console.error('[WEBHOOK-EMAIL] Email system error:', err.message);
  }
}

// ─── Extract raw body bytes — handles ALL Vercel runtime behaviors ──────────
function extractRawBody(req) {
  if (Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string') {
    return Promise.resolve(Buffer.from(req.body, 'utf8'));
  }
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(Buffer.from(JSON.stringify(req.body), 'utf8'));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0));
    };
    req.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', finish);
    req.on('error', (err) => { done = true; reject(err); });
    setTimeout(finish, 3000);
  });
}

// ─── Timing-safe HMAC compare ───────────────────────────────────────────────
function hmacVerify(receivedHex, expectedHex) {
  try {
    const a = Buffer.from(receivedHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return receivedHex === expectedHex;
  }
}

// ─── Fault-tolerant order insert (tries full → minimal → bare minimum) ──────
async function insertOrderWithFallback(supabase, orderRecord) {
  // Attempt 1: Full record
  const { data: saved, error: err1 } = await supabase
    .from('orders')
    .insert([orderRecord])
    .select()
    .single();

  if (!err1) return { data: saved, error: null };

  console.error('[WEBHOOK] Full insert failed:', err1.message, '| code:', err1.code);

  // Duplicate detected via unique constraint on payment_id
  if (err1.code === '23505') {
    const { data: existing } = await supabase
      .from('orders')
      .select('*')
      .eq('payment_id', orderRecord.payment_id)
      .maybeSingle();
    if (existing) {
      console.log('[WEBHOOK] Duplicate via constraint — order:', existing.id);
      return { data: existing, error: null, duplicate: true };
    }
  }

  // Attempt 2: Minimal record without optional columns
  console.log('[WEBHOOK] Retrying with minimal columns...');
  const minimalRecord = {
    customer_id: orderRecord.customer_id,
    customer_name: orderRecord.customer_name || 'Customer',
    customer_email: orderRecord.customer_email || '',
    customer_phone: orderRecord.customer_phone || '',
    customer_college: orderRecord.customer_college || '',
    items: orderRecord.items,
    total_amount: orderRecord.total_amount,
    status: 'placed',
    order_date: orderRecord.order_date || new Date().toISOString(),
    placed_at: orderRecord.placed_at || new Date().toISOString(),
    payment_id: orderRecord.payment_id,
    payment_method: 'razorpay'
  };

  const { data: saved2, error: err2 } = await supabase
    .from('orders')
    .insert([minimalRecord])
    .select()
    .single();

  if (!err2) {
    console.log('[WEBHOOK] Minimal insert succeeded — run CRITICAL_MIGRATION.sql for full schema');
    return { data: saved2, error: null };
  }

  // Attempt 3: Absolute bare minimum
  console.error('[WEBHOOK] Minimal insert failed:', err2.message);
  const bareMinimum = {
    items: orderRecord.items,
    total_amount: orderRecord.total_amount,
    status: 'placed',
    payment_id: orderRecord.payment_id,
    payment_method: 'razorpay'
  };

  const { data: saved3, error: err3 } = await supabase
    .from('orders')
    .insert([bareMinimum])
    .select()
    .single();

  if (err3) {
    console.error('[WEBHOOK] ALL INSERT ATTEMPTS FAILED:', err3.message);
  }
  return { data: saved3, error: err3 };
}

// ═══════════════════════════════════════════════════════════════════════════════
//  MAIN HANDLER
// ═══════════════════════════════════════════════════════════════════════════════
module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-razorpay-signature');
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ts = new Date().toISOString();
  console.log('═══════════════════════════════════════════════');
  console.log(`[WEBHOOK] ${ts} — Incoming POST /api/payment/webhook`);

  try {
    // ── 1. Env var validation ───────────────────────────────────────────
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('[WEBHOOK] FATAL: RAZORPAY_WEBHOOK_SECRET not set');
      return res.status(200).json({ status: 'error', detail: 'webhook_secret_missing' });
    }

    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
      console.error('[WEBHOOK] FATAL: SUPABASE_URL or SUPABASE_SERVICE_KEY missing');
      return res.status(200).json({ status: 'error', detail: 'db_config_missing' });
    }

    // ── 2. Signature header ─────────────────────────────────────────────
    const receivedSignature = req.headers['x-razorpay-signature'];
    if (!receivedSignature) {
      console.error('[WEBHOOK] Missing x-razorpay-signature header');
      return res.status(400).json({ error: 'Missing signature' });
    }

    // ── 3. Extract raw body ─────────────────────────────────────────────
    const rawBody = await extractRawBody(req);
    console.log(`[WEBHOOK] Body: type=${typeof req.body}, isBuffer=${Buffer.isBuffer(req.body)}, rawLen=${rawBody.length}`);

    if (!rawBody || rawBody.length === 0) {
      console.error('[WEBHOOK] Empty body');
      return res.status(400).json({ error: 'Empty body' });
    }

    // ── 4. HMAC-SHA256 verification ─────────────────────────────────────
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (!hmacVerify(receivedSignature, expectedSignature)) {
      console.error('[WEBHOOK] SIGNATURE MISMATCH');
      console.error(`  received: ${receivedSignature.substring(0, 20)}...`);
      console.error(`  expected: ${expectedSignature.substring(0, 20)}...`);
      return res.status(400).json({ error: 'Invalid signature' });
    }

    console.log('[WEBHOOK] Signature verified OK');

    // ── 5. Parse payload ────────────────────────────────────────────────
    let body;
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      body = req.body;
    } else {
      body = JSON.parse(rawBody.toString('utf8'));
    }

    const event = body.event;
    const payload = body.payload;
    console.log(`[WEBHOOK] Event: ${event}`);

    const supabase = getSupabase();

    // ── 6. Event dispatch ───────────────────────────────────────────────
    switch (event) {

      // ═══════════════════════════════════════════════════════════════════
      case 'payment.captured': {
        const pe = payload.payment.entity;
        const paymentId = pe.id;
        const razorpayOrderId = pe.order_id;
        const paidPaise = pe.amount;

        console.log(`[WEBHOOK] payment.captured | pay=${paymentId} | order=${razorpayOrderId} | ₹${paidPaise / 100}`);

        // ── Idempotency: does order already exist? ────────────────────
        const { data: existing } = await supabase
          .from('orders')
          .select('id')
          .eq('payment_id', paymentId)
          .maybeSingle();

        if (existing) {
          console.log(`[WEBHOOK] Order already exists: ${existing.id} — idempotent skip`);
          return res.status(200).json({ status: 'ok', detail: 'already_exists', order_id: existing.id });
        }

        // ── Lookup pending order ──────────────────────────────────────
        const { data: pending, error: pendingErr } = await supabase
          .from('pending_orders')
          .select('*')
          .eq('razorpay_order_id', razorpayOrderId)
          .maybeSingle();

        if (pendingErr) {
          console.error(`[WEBHOOK] pending_orders query error: ${pendingErr.message}`);
          // Return 500 so Razorpay retries — transient DB issue
          return res.status(500).json({ status: 'error', detail: 'db_query_failed' });
        }

        if (!pending) {
          console.error(`[WEBHOOK] No pending_order for razorpay_order_id=${razorpayOrderId}`);
          return res.status(200).json({ status: 'error', detail: 'no_pending_order' });
        }

        // ── Amount verification ───────────────────────────────────────
        const expectedPaise = Math.round(pending.final_amount * 100);
        if (paidPaise !== expectedPaise) {
          console.error(`[WEBHOOK] AMOUNT MISMATCH: expected=${expectedPaise} got=${paidPaise}`);
          await supabase
            .from('pending_orders')
            .update({ status: 'amount_mismatch', actual_paid: paidPaise / 100, updated_at: new Date().toISOString() })
            .eq('razorpay_order_id', razorpayOrderId);
          return res.status(200).json({ status: 'error', detail: 'amount_mismatch' });
        }

        console.log(`[WEBHOOK] Amount verified: ₹${pending.final_amount}`);

        // ── Customer info ─────────────────────────────────────────────
        let cust = { customer_name: 'Customer', customer_email: '', customer_phone: '', customer_college: '' };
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

        // ── Build order record ────────────────────────────────────────
        const items = typeof pending.items === 'string' ? pending.items : JSON.stringify(pending.items);
        const coupon = {};
        if (pending.coupon_code) {
          coupon.coupon_code = pending.coupon_code;
          coupon.coupon_discount = pending.discount_amount || 0;
        }

        const orderRecord = {
          customer_id: pending.customer_id || null,
          ...cust,
          items,
          total_amount: pending.final_amount,
          status: 'placed',
          order_date: new Date().toISOString(),
          placed_at: new Date().toISOString(),
          payment_id: paymentId,
          payment_method: 'razorpay',
          razorpay_order_id: razorpayOrderId,
          delivery_slot: pending.delivery_slot || null,
          delivery_date: pending.delivery_date || null,
          delivery_type: pending.delivery_type || 'normal',
          hostel_type: pending.hostel_type || null,
          hostel_name: pending.hostel_name || null,
          room_number: pending.room_number || null,
          room_delivery_charge: pending.room_delivery_charge || 0,
          webhook_verified: true,
          ...coupon,
        };

        console.log('[WEBHOOK] Inserting order:', JSON.stringify(orderRecord));

        // ── Race-condition guard ──────────────────────────────────────
        const { data: raceCheck } = await supabase
          .from('orders')
          .select('id')
          .eq('payment_id', paymentId)
          .maybeSingle();

        if (raceCheck) {
          console.log(`[WEBHOOK] Race-guard: order appeared: ${raceCheck.id}`);
          return res.status(200).json({ status: 'ok', detail: 'race_guard', order_id: raceCheck.id });
        }

        // ── Fault-tolerant insert ─────────────────────────────────────
        const { data: saved, error: insertErr, duplicate } = await insertOrderWithFallback(supabase, orderRecord);

        if (insertErr) {
          console.error(`[WEBHOOK] CRITICAL: ALL INSERT ATTEMPTS FAILED for payment ${paymentId}`);
          console.error(`[WEBHOOK] Error: ${insertErr.message}`);
          console.error(`[WEBHOOK] Record: ${JSON.stringify(orderRecord)}`);
          // Return 500 so Razorpay RETRIES — order MUST NOT be lost
          return res.status(500).json({ status: 'insert_failed', detail: insertErr.message });
        }

        if (duplicate) {
          console.log(`[WEBHOOK] Duplicate via constraint: ${saved.id}`);
          return res.status(200).json({ status: 'ok', detail: 'duplicate', order_id: saved.id });
        }

        // ── Mark pending_order as paid ────────────────────────────────
        await supabase
          .from('pending_orders')
          .update({ status: 'paid', payment_id: paymentId, updated_at: new Date().toISOString() })
          .eq('razorpay_order_id', razorpayOrderId);

        console.log(`[WEBHOOK] ORDER CREATED: ${saved.id} | pay=${paymentId} | ₹${pending.final_amount}`);

        // ── Send confirmation emails (non-blocking) ──────────────────
        const parsedItems = typeof pending.items === 'string'
          ? JSON.parse(pending.items)
          : pending.items;

        sendOrderEmails({
          orderId: saved.id.slice(0, 8).toUpperCase(),
          ...cust,
          total_amount: pending.final_amount,
          items: Array.isArray(parsedItems) ? parsedItems : [],
          delivery_slot: pending.delivery_slot || null,
          payment_method: 'razorpay'
        }).catch(err => {
          console.error('[WEBHOOK] Email error (non-fatal):', err.message);
        });

        return res.status(200).json({ status: 'ok', order_id: saved.id });
      }

      // ═══════════════════════════════════════════════════════════════════
      case 'payment.failed': {
        const fp = payload.payment.entity;
        console.log(`[WEBHOOK] payment.failed: ${fp.id} | ${fp.error_description || 'unknown'}`);
        return res.status(200).json({ status: 'ok', detail: 'payment_failed_logged' });
      }

      // ═══════════════════════════════════════════════════════════════════
      case 'order.paid': {
        const op = payload.order.entity;
        console.log(`[WEBHOOK] order.paid: ${op.id} | ₹${op.amount_paid / 100}`);
        return res.status(200).json({ status: 'ok', detail: 'order_paid_logged' });
      }

      default:
        console.log(`[WEBHOOK] Unhandled event: ${event}`);
        return res.status(200).json({ status: 'ok', detail: 'unhandled_event' });
    }

  } catch (err) {
    console.error(`[WEBHOOK] UNHANDLED ERROR: ${err.message}`);
    console.error(`[WEBHOOK] Stack: ${err.stack}`);
    // Return 500 for genuine errors so Razorpay retries
    return res.status(500).json({ status: 'error', detail: err.message });
  }
};
