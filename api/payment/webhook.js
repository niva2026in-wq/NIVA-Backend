/**
 * ============================================================================
 * RAZORPAY WEBHOOK — Standalone Vercel Serverless Function
 * ============================================================================
 *
 * WHY STANDALONE?
 *   On Vercel, Express's bodyParser.json() can consume the request body stream
 *   before we can capture the raw bytes.  Razorpay HMAC-SHA256 signature
 *   verification REQUIRES the exact original bytes.  A standalone function
 *   gives us full control: we read the raw body ourselves, verify the HMAC,
 *   then parse JSON only after verification succeeds.
 *
 * ROUTE (configured in vercel.json):
 *   POST  /api/payment/webhook
 *
 * EVENTS HANDLED:
 *   payment.captured  → Idempotent order creation from pending_orders
 *   payment.failed    → Logged (no order created)
 *   order.paid        → Logged for confirmation
 *
 * IMPORTANT:
 *   • Always return 200 to Razorpay, even on processing errors, to prevent
 *     infinite retries.  Only return 400 on signature mismatch.
 *   • Idempotent: safe to receive the same event multiple times.
 * ============================================================================
 */

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

// ─── Supabase client (lazy-initialized at first request) ────────────────────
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

// ─── Read the raw request body as a Buffer ──────────────────────────────────
function getRawBody(req) {
  return new Promise((resolve, reject) => {
    // If Vercel already buffered the body (some runtimes do), try that first
    if (Buffer.isBuffer(req.body)) {
      return resolve(req.body);
    }

    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (err) => reject(err));

    // Safety: timeout after 10 s in case the stream never ends
    setTimeout(() => reject(new Error('Body read timeout (10s)')), 10000);
  });
}

// ─── Main handler ───────────────────────────────────────────────────────────
module.exports = async (req, res) => {
  // ── CORS preflight ──────────────────────────────────────────────────────
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-razorpay-signature');
    return res.status(200).end();
  }

  // ── Only POST ───────────────────────────────────────────────────────────
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const startMs = Date.now();

  try {
    console.log('─────────────────────────────────────────────');
    console.log('🔔 [WEBHOOK] Incoming request at', new Date().toISOString());

    // ── 1. Environment check ────────────────────────────────────────────
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('🚨 [WEBHOOK] RAZORPAY_WEBHOOK_SECRET is not set');
      return res.status(500).json({ error: 'Webhook secret not configured' });
    }

    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
      console.error('🚨 [WEBHOOK] Supabase env vars missing');
      return res.status(500).json({ error: 'Database not configured' });
    }

    // Lazy-init Supabase client (env vars available at request time on Vercel)
    const supabase = getSupabase();

    // ── 2. Signature header ─────────────────────────────────────────────
    const receivedSignature = req.headers['x-razorpay-signature'];
    if (!receivedSignature) {
      console.error('🚨 [WEBHOOK] Missing x-razorpay-signature header');
      return res.status(400).json({ error: 'Missing signature header' });
    }

    // ── 3. Read raw body ────────────────────────────────────────────────
    let rawBody;
    try {
      rawBody = await getRawBody(req);
    } catch (bodyErr) {
      console.error('🚨 [WEBHOOK] Failed to read body:', bodyErr.message);
      return res.status(500).json({ error: 'Failed to read request body' });
    }

    if (!rawBody || rawBody.length === 0) {
      console.error('🚨 [WEBHOOK] Empty body received');
      return res.status(400).json({ error: 'Empty body' });
    }

    console.log(`📦 [WEBHOOK] Body size: ${rawBody.length} bytes`);

    // ── 4. HMAC-SHA256 signature verification ───────────────────────────
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const isValid = crypto.timingSafeEqual
      ? (() => {
          try {
            const a = Buffer.from(receivedSignature, 'hex');
            const b = Buffer.from(expectedSignature, 'hex');
            return a.length === b.length && crypto.timingSafeEqual(a, b);
          } catch {
            return receivedSignature === expectedSignature;
          }
        })()
      : receivedSignature === expectedSignature;

    if (!isValid) {
      console.error('🚨 [WEBHOOK] SIGNATURE MISMATCH');
      console.error('   received :', receivedSignature.substring(0, 16) + '…');
      console.error('   expected :', expectedSignature.substring(0, 16) + '…');
      return res.status(400).json({ error: 'Invalid signature' });
    }

    console.log('✅ [WEBHOOK] Signature verified');

    // ── 5. Parse body ───────────────────────────────────────────────────
    let body;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch (parseErr) {
      console.error('🚨 [WEBHOOK] JSON parse error:', parseErr.message);
      return res.status(400).json({ error: 'Invalid JSON body' });
    }

    const event = body.event;
    const payload = body.payload;

    console.log(`🔔 [WEBHOOK] Event: ${event}`);

    // ── 6. Handle events ────────────────────────────────────────────────
    switch (event) {
      // ────────────────────────────────────────────────────────────────
      case 'payment.captured': {
        const paymentEntity = payload.payment.entity;
        const paymentId = paymentEntity.id;
        const razorpayOrderId = paymentEntity.order_id;
        const paidAmountPaise = paymentEntity.amount;

        console.log(`💰 [WEBHOOK] payment.captured | payment: ${paymentId} | order: ${razorpayOrderId} | ₹${paidAmountPaise / 100}`);

        // ── Idempotency: check if order already exists ──────────────
        const { data: existingOrder } = await supabase
          .from('orders')
          .select('id')
          .eq('payment_id', paymentId)
          .maybeSingle();

        if (existingOrder) {
          console.log(`✅ [WEBHOOK] Order already exists: ${existingOrder.id} — skipping`);
          break;
        }

        // ── Fetch pending order ─────────────────────────────────────
        console.log(`🔍 [WEBHOOK] No order for ${paymentId}. Looking up pending_orders…`);

        const { data: pendingOrder, error: pendingError } = await supabase
          .from('pending_orders')
          .select('*')
          .eq('razorpay_order_id', razorpayOrderId)
          .maybeSingle();

        if (pendingError) {
          console.error('❌ [WEBHOOK] pending_orders query error:', pendingError.message);
          break;
        }

        if (!pendingOrder) {
          console.error(`❌ [WEBHOOK] No pending_order for razorpay_order_id: ${razorpayOrderId}`);
          break;
        }

        // ── Amount verification ─────────────────────────────────────
        const expectedAmountPaise = Math.round(pendingOrder.final_amount * 100);
        if (paidAmountPaise !== expectedAmountPaise) {
          console.error(`🚨 [WEBHOOK] AMOUNT MISMATCH: expected ${expectedAmountPaise}, got ${paidAmountPaise}`);
          await supabase
            .from('pending_orders')
            .update({
              status: 'amount_mismatch',
              actual_paid: paidAmountPaise / 100,
              updated_at: new Date().toISOString(),
            })
            .eq('razorpay_order_id', razorpayOrderId);
          break;
        }

        // ── Fetch customer info ─────────────────────────────────────
        let customerData = {
          customer_name: 'Customer',
          customer_email: '',
          customer_phone: '',
          customer_college: '',
        };

        if (pendingOrder.customer_id) {
          const { data: customer } = await supabase
            .from('customers')
            .select('name, email, phone, college')
            .eq('id', pendingOrder.customer_id)
            .maybeSingle();

          if (customer) {
            customerData = {
              customer_name: customer.name || 'Customer',
              customer_email: customer.email || '',
              customer_phone: customer.phone || '',
              customer_college: customer.college || '',
            };
          }
        }

        // ── Prepare order record ────────────────────────────────────
        const orderItems =
          typeof pendingOrder.items === 'string'
            ? pendingOrder.items
            : JSON.stringify(pendingOrder.items);

        const couponData = {};
        if (pendingOrder.coupon_code) {
          couponData.coupon_code = pendingOrder.coupon_code;
          couponData.coupon_discount = pendingOrder.discount_amount || 0;
        }

        const orderRecord = {
          customer_id: pendingOrder.customer_id || null,
          ...customerData,
          items: orderItems,
          total_amount: pendingOrder.final_amount,
          status: 'placed',
          order_date: new Date().toISOString(),
          placed_at: new Date().toISOString(),
          payment_id: paymentId,
          payment_method: 'razorpay',
          razorpay_order_id: razorpayOrderId || null,
          delivery_slot: pendingOrder.delivery_slot || null,
          delivery_date: pendingOrder.delivery_date || null,
          ...couponData,
        };

        console.log('📦 [WEBHOOK] Order payload:', JSON.stringify(orderRecord, null, 2));

        // ── Race-condition guard (double-check before insert) ───────
        const { data: raceCheck } = await supabase
          .from('orders')
          .select('id')
          .eq('payment_id', paymentId)
          .maybeSingle();

        if (raceCheck) {
          console.log(`✅ [WEBHOOK] Race-condition: order appeared: ${raceCheck.id}`);
          break;
        }

        // ── Insert order ────────────────────────────────────────────
        const { data: savedOrder, error: orderError } = await supabase
          .from('orders')
          .insert([orderRecord])
          .select()
          .single();

        if (orderError) {
          console.error('❌ [WEBHOOK] Order insert failed:', orderError.message);
          console.error('   Detail:', JSON.stringify(orderError));
          break;
        }

        // ── Mark pending_order as paid ──────────────────────────────
        await supabase
          .from('pending_orders')
          .update({
            status: 'paid',
            payment_id: paymentId,
            updated_at: new Date().toISOString(),
          })
          .eq('razorpay_order_id', razorpayOrderId);

        console.log(`✅ [WEBHOOK] Order created: ${savedOrder.id} | payment: ${paymentId}`);
        break;
      }

      // ────────────────────────────────────────────────────────────────
      case 'payment.failed': {
        const failedPayment = payload.payment.entity;
        console.log(`❌ [WEBHOOK] payment.failed: ${failedPayment.id} | ${failedPayment.error_description || 'unknown'}`);
        break;
      }

      // ────────────────────────────────────────────────────────────────
      case 'order.paid': {
        const paidOrder = payload.order.entity;
        console.log(`✅ [WEBHOOK] order.paid: ${paidOrder.id} | ₹${paidOrder.amount_paid / 100}`);
        break;
      }

      // ────────────────────────────────────────────────────────────────
      default:
        console.log(`ℹ️ [WEBHOOK] Unhandled event: ${event}`);
    }

    // ── 7. Always 200 to Razorpay ───────────────────────────────────────
    const elapsed = Date.now() - startMs;
    console.log(`✅ [WEBHOOK] Done in ${elapsed}ms — returning 200`);
    return res.status(200).json({ status: 'ok', ms: elapsed });

  } catch (error) {
    // ── Catch-all: still return 200 to prevent Razorpay retry storms ────
    console.error('❌ [WEBHOOK] Unhandled error:', error.message);
    console.error('   Stack:', error.stack);
    return res.status(200).json({ status: 'error_logged' });
  }
};
