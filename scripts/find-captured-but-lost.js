#!/usr/bin/env node
/**
 * READ-ONLY: identify captured Razorpay payments whose NIVA order was never
 * created (the "charged but no order" cases from the incident report).
 *
 * For a bounded sample of stale 'pending' intents it asks Razorpay for the
 * authoritative payment status and checks whether an order exists for the
 * captured payment id. Writes NOTHING (to the DB or Razorpay) and prints only
 * masked ids + amounts.
 *
 *   node scripts/find-captured-but-lost.js [sampleSize] [lookbackDays]
 */
require('dotenv').config();
if (!process.env.VERCEL) {
  try { require('dotenv').config({ path: '.env.local', override: true }); } catch { /* optional */ }
}
const { createClient } = require('@supabase/supabase-js');
const Razorpay = require('razorpay');

const SAMPLE = Math.min(parseInt(process.argv[2], 10) || 60, 200);
const LOOKBACK_DAYS = parseInt(process.argv[3], 10) || 10;

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_KEY;
const rzpId = process.env.RAZORPAY_KEY_ID;
const rzpSecret = process.env.RAZORPAY_KEY_SECRET;

if (!url || !key) { console.error('Supabase creds missing'); process.exit(1); }
if (!rzpId || !rzpSecret) { console.error('Razorpay creds missing — cannot verify capture status'); process.exit(1); }

const supabase = createClient(url, key, { auth: { persistSession: false } });
const razorpay = new Razorpay({ key_id: rzpId, key_secret: rzpSecret });
const mask = (s) => (s ? String(s).slice(0, 12) + '…' : '—');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log(`\nMode: ${rzpId.startsWith('rzp_live_') ? 'LIVE' : 'TEST'} | sample=${SAMPLE} | lookback=${LOOKBACK_DAYS}d`);
  console.log('Scanning stale pending intents against Razorpay (read-only)…\n');

  const olderThan = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const lookbackFrom = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const { data: stuck, error } = await supabase
    .from('pending_orders')
    .select('razorpay_order_id, payment_type, final_amount, created_at, customer_id')
    .eq('status', 'pending')
    .lt('created_at', olderThan)
    .gte('created_at', lookbackFrom)
    .order('created_at', { ascending: false })
    .limit(SAMPLE);

  if (error) { console.error('Query failed:', error.message); process.exit(1); }

  const lost = [];
  const tally = { sampled: 0, captured: 0, capturedWithOrder: 0, capturedNoOrder: 0, notCaptured: 0, errors: 0 };

  for (const row of stuck || []) {
    tally.sampled++;
    try {
      const payments = await razorpay.orders.fetchPayments(row.razorpay_order_id);
      const captured = (payments.items || []).find((p) => p.status === 'captured');
      if (!captured) { tally.notCaptured++; await sleep(120); continue; }
      tally.captured++;

      const { data: order } = await supabase
        .from('orders')
        .select('id')
        .eq('payment_id', captured.id)
        .maybeSingle();

      if (order) {
        tally.capturedWithOrder++;
      } else {
        tally.capturedNoOrder++;
        lost.push({
          razorpay_order_id: row.razorpay_order_id,
          payment_id: captured.id,
          amount_rupees: (captured.amount / 100).toFixed(2),
          payment_type: row.payment_type || '(prepaid)',
          customer_id: row.customer_id,
          captured_at: captured.created_at ? new Date(captured.created_at * 1000).toISOString() : '—',
        });
      }
    } catch (e) {
      tally.errors++;
    }
    await sleep(150); // gentle on Razorpay rate limits
  }

  console.log('──────────── SUMMARY ────────────');
  console.log(JSON.stringify(tally, null, 2));

  if (lost.length) {
    console.log(`\n⚠  CAPTURED-BUT-LOST (charged, no order) — ${lost.length} found in sample:`);
    console.log('  rzp_order        payment_id        ₹amount    type           captured_at');
    for (const l of lost) {
      console.log(
        `  ${mask(l.razorpay_order_id).padEnd(15)} ${mask(l.payment_id).padEnd(15)} ${String(l.amount_rupees).padStart(8)}   ${String(l.payment_type).padEnd(13)} ${l.captured_at}`
      );
    }
    const byType = lost.reduce((a, l) => { a[l.payment_type] = (a[l.payment_type] || 0) + 1; return a; }, {});
    console.log('\n  by payment_type:', JSON.stringify(byType));
    console.log('\n  → Recoverable via POST /api/payment/reconcile (prepaid + cod_advance) or');
    console.log('    admin retry POST /api/admin/payments/:razorpayOrderId/retry.');
    console.log('    external_cod cases are flagged for manual finalization (dedicated settlement fields).');
  } else {
    console.log('\n✓ No captured-but-lost payments in this sample.');
  }
  console.log('\n(No data was modified.)\n');
  process.exit(0);
})().catch((e) => { console.error('Error:', e.message); process.exit(1); });
