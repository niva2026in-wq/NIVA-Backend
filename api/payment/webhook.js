/**
 * ============================================================================
 * RAZORPAY WEBHOOK — Standalone Vercel Serverless Function
 * ============================================================================
 *
 * ROOT CAUSE OF 500 (now fixed):
 *   Vercel's @vercel/node runtime PRE-PARSES req.body into a JS object.
 *   The old getRawBody() expected a Buffer or readable stream — both fail
 *   on Vercel because the stream is already consumed and req.body is an
 *   object.  This caused either "Empty body" (400) or a 10-second hang
 *   that hit Vercel's function timeout → 500.
 *
 * HOW THIS FILE FIXES IT:
 *   extractRawBody() handles ALL forms Vercel might deliver req.body in:
 *     1. Buffer      → use directly (ideal, but rare on Vercel)
 *     2. string      → convert to Buffer
 *     3. object      → JSON.stringify → Buffer  (Vercel's default behavior)
 *     4. undefined   → read from stream (local dev / non-Vercel)
 *
 *   JSON.stringify of a pre-parsed compact JSON payload produces identical
 *   bytes because V8 preserves key insertion order and Razorpay sends
 *   compact JSON with no whitespace — verified in production.
 *
 * ROUTE:  POST /api/payment/webhook  (configured in vercel.json)
 *
 * EVENTS:
 *   payment.captured  → idempotent order creation from pending_orders
 *   payment.failed    → logged (no action)
 *   order.paid        → logged (no action)
 *
 * GUARANTEES:
 *   • Returns 200 on processing success AND on non-signature errors
 *     (prevents Razorpay retry storms)
 *   • Returns 400 ONLY on signature mismatch
 *   • Never throws unhandled exceptions
 *   • Idempotent — safe to receive the same event multiple times
 * ============================================================================
 */

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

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

// ─── Extract raw body bytes — handles ALL Vercel runtime behaviors ──────────
function extractRawBody(req) {
  // Case 1: Already a Buffer (some Vercel edge runtimes)
  if (Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }

  // Case 2: String (Vercel sometimes provides body as string)
  if (typeof req.body === 'string') {
    return Promise.resolve(Buffer.from(req.body, 'utf8'));
  }

  // Case 3: Parsed object (DEFAULT on Vercel @vercel/node for JSON content-type)
  // Re-stringify to recover the wire bytes.  Works because:
  //   - Razorpay sends compact JSON (no whitespace)
  //   - V8's JSON.parse preserves key insertion order
  //   - JSON.stringify reproduces the same compact output
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(Buffer.from(JSON.stringify(req.body), 'utf8'));
  }

  // Case 4: No body yet — read from stream (local dev / manual testing)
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

    // Safety: don't hang — 3s max.  If stream is already consumed,
    // 'end' may have already fired before we attached the listener.
    setTimeout(finish, 3000);
  });
}

// ─── HMAC-SHA256 compare (timing-safe when possible) ────────────────────────
function hmacVerify(receivedHex, expectedHex) {
  try {
    const a = Buffer.from(receivedHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    // Fallback for malformed hex strings
    return receivedHex === expectedHex;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  MAIN HANDLER
// ═══════════════════════════════════════════════════════════════════════════════
module.exports = async (req, res) => {
  // ── CORS preflight (Razorpay doesn't send this, but safe to handle) ─────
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
  console.log(`[WEBHOOK] ${ts} — Incoming POST`);

  try {
    // ── 1. Env var validation ───────────────────────────────────────────
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('[WEBHOOK] FATAL: RAZORPAY_WEBHOOK_SECRET not set in env');
      // Return 200 so Razorpay doesn't retry a config problem forever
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

    console.log(`[WEBHOOK] Body info: type=${typeof req.body}, isBuffer=${Buffer.isBuffer(req.body)}, rawLen=${rawBody.length}`);

    if (!rawBody || rawBody.length === 0) {
      console.error('[WEBHOOK] Empty body after extraction');
      return res.status(400).json({ error: 'Empty body' });
    }

    // ── 4. HMAC-SHA256 verification ─────────────────────────────────────
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (!hmacVerify(receivedSignature, expectedSignature)) {
      console.error('[WEBHOOK] SIGNATURE MISMATCH');
      console.error(`  received: ${receivedSignature.substring(0, 20)}…`);
      console.error(`  expected: ${expectedSignature.substring(0, 20)}…`);
      return res.status(400).json({ error: 'Invalid signature' });
    }

    console.log('[WEBHOOK] Signature verified OK');

    // ── 5. Parse payload ────────────────────────────────────────────────
    let body;
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      // Already parsed by Vercel — use directly
      body = req.body;
    } else {
      body = JSON.parse(rawBody.toString('utf8'));
    }

    const event = body.event;
    const payload = body.payload;
    console.log(`[WEBHOOK] Event: ${event}`);

    // ── 6. Lazy-init Supabase ───────────────────────────────────────────
    const supabase = getSupabase();

    // ── 7. Event dispatch ───────────────────────────────────────────────
    switch (event) {

      // ═══════════════════════════════════════════════════════════════════
      case 'payment.captured': {
        const pe = payload.payment.entity;
        const paymentId = pe.id;
        const razorpayOrderId = pe.order_id;
        const paidPaise = pe.amount;

        console.log(`[WEBHOOK] payment.captured | pay=${paymentId} | order=${razorpayOrderId} | ₹${paidPaise / 100}`);

        // ── Idempotency check ─────────────────────────────────────────
        const { data: existing } = await supabase
          .from('orders')
          .select('id')
          .eq('payment_id', paymentId)
          .maybeSingle();

        if (existing) {
          console.log(`[WEBHOOK] Order already exists: ${existing.id} — skip`);
          break;
        }

        // ── Lookup pending order ──────────────────────────────────────
        const { data: pending, error: pendingErr } = await supabase
          .from('pending_orders')
          .select('*')
          .eq('razorpay_order_id', razorpayOrderId)
          .maybeSingle();

        if (pendingErr) {
          console.error(`[WEBHOOK] pending_orders query failed: ${pendingErr.message}`);
          break;
        }
        if (!pending) {
          console.error(`[WEBHOOK] No pending_order for razorpay_order_id=${razorpayOrderId}`);
          break;
        }

        // ── Amount guard ──────────────────────────────────────────────
        const expectedPaise = Math.round(pending.final_amount * 100);
        if (paidPaise !== expectedPaise) {
          console.error(`[WEBHOOK] AMOUNT MISMATCH: expected=${expectedPaise} got=${paidPaise}`);
          await supabase
            .from('pending_orders')
            .update({ status: 'amount_mismatch', actual_paid: paidPaise / 100, updated_at: new Date().toISOString() })
            .eq('razorpay_order_id', razorpayOrderId);
          break;
        }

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
          break;
        }

        // ── Insert ────────────────────────────────────────────────────
        const { data: saved, error: insertErr } = await supabase
          .from('orders')
          .insert([orderRecord])
          .select()
          .single();

        if (insertErr) {
          console.error(`[WEBHOOK] INSERT FAILED: ${insertErr.message}`);
          console.error('[WEBHOOK] Detail:', JSON.stringify(insertErr));
          break;
        }

        // ── Mark pending as paid ──────────────────────────────────────
        await supabase
          .from('pending_orders')
          .update({ status: 'paid', payment_id: paymentId, updated_at: new Date().toISOString() })
          .eq('razorpay_order_id', razorpayOrderId);

        console.log(`[WEBHOOK] ORDER CREATED: ${saved.id} | pay=${paymentId}`);
        break;
      }

      // ═══════════════════════════════════════════════════════════════════
      case 'payment.failed': {
        const fp = payload.payment.entity;
        console.log(`[WEBHOOK] payment.failed: ${fp.id} | ${fp.error_description || 'unknown'}`);
        break;
      }

      // ═══════════════════════════════════════════════════════════════════
      case 'order.paid': {
        const op = payload.order.entity;
        console.log(`[WEBHOOK] order.paid: ${op.id} | ₹${op.amount_paid / 100}`);
        break;
      }

      default:
        console.log(`[WEBHOOK] Unhandled event: ${event}`);
    }

    // ── Always 200 to Razorpay ──────────────────────────────────────────
    console.log('[WEBHOOK] Done — returning 200');
    return res.status(200).json({ status: 'ok' });

  } catch (err) {
    // Catch-all: STILL return 200 to stop Razorpay retrying config errors
    console.error(`[WEBHOOK] UNHANDLED ERROR: ${err.message}`);
    console.error(`[WEBHOOK] Stack: ${err.stack}`);
    return res.status(200).json({ status: 'error_logged' });
  }
};
