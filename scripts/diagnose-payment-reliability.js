#!/usr/bin/env node
/**
 * READ-ONLY payment-reliability forensic diagnostic.
 *
 * Verifies DB invariants the payment code assumes, and surfaces WHAT is actually
 * failing in production using the app's own payment_issues audit log plus the
 * webhook-effectiveness timeline. Performs NO writes and prints NO PII.
 *
 *   node scripts/diagnose-payment-reliability.js
 */
require('dotenv').config();
if (!process.env.VERCEL) {
  try { require('dotenv').config({ path: '.env.local', override: true }); } catch { /* optional */ }
}
const { createClient } = require('@supabase/supabase-js');

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_KEY;
if (!url || !key) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set in .env');
  process.exit(1);
}
const supabase = createClient(url, key, { auth: { persistSession: false } });

const line = (s = '') => console.log(s);
const ok = (s) => console.log('  [OK]   ' + s);
const warn = (s) => console.log('  [WARN] ' + s);
const bad = (s) => console.log('  [FAIL] ' + s);

const NOT_EXIST_CODES = new Set(['42P01', 'PGRST205', 'PGRST202']);
function isMissing(error) {
  if (!error) return false;
  if (NOT_EXIST_CODES.has(error.code)) return true;
  return /could not find the table|does not exist/i.test(error.message || '');
}

async function tableExists(name) {
  const { error } = await supabase.from(name).select('*', { head: true, count: 'exact' }).limit(1);
  if (!error) return true;
  if (isMissing(error)) return false;
  return true; // RLS / other → table is there
}

async function columnExists(table, column) {
  const { error } = await supabase.from(table).select(column).limit(1);
  if (!error) return true;
  if (error.code === '42703' || /column .* does not exist/i.test(error.message || '')) return false;
  return true;
}

async function countWhere(table, build) {
  let q = supabase.from(table).select('*', { head: true, count: 'exact' });
  if (build) q = build(q);
  const { count, error } = await q;
  if (error) return { count: null, error };
  return { count: count || 0 };
}

const daysAgoIso = (d) => new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();

(async () => {
  line('\n============================================================');
  line(' PAYMENT RELIABILITY FORENSIC DIAGNOSTIC (read-only)');
  line('============================================================');

  // 1. Reliability tables ---------------------------------------------------
  line('\n1. Reliability tables / view');
  const hasWebhookEvents = await tableExists('webhook_events');
  const hasPaymentIssues = await tableExists('payment_issues');
  const hasReconView = await tableExists('payment_reconciliation');
  (hasWebhookEvents ? ok : bad)('webhook_events ' + (hasWebhookEvents ? 'exists' : 'MISSING'));
  (hasPaymentIssues ? ok : bad)('payment_issues ' + (hasPaymentIssues ? 'exists' : 'MISSING'));
  (hasReconView ? ok : warn)('payment_reconciliation view ' + (hasReconView ? 'exists' : 'MISSING (apply migration 025)'));

  // 2. The app's own failure log -------------------------------------------
  line('\n2. payment_issues — what actually failed (most recent 1000)');
  if (hasPaymentIssues) {
    const { data, error } = await supabase
      .from('payment_issues')
      .select('issue_type, created_at, resolved')
      .order('created_at', { ascending: false })
      .limit(1000);
    if (error) {
      warn('could not read payment_issues: ' + error.message);
    } else if (!data.length) {
      ok('payment_issues is EMPTY — no recorded no_pending_order / amount_mismatch failures.');
    } else {
      const byType = {};
      let unresolved = 0;
      for (const r of data) {
        byType[r.issue_type] = (byType[r.issue_type] || 0) + 1;
        if (r.resolved === false) unresolved++;
      }
      line('     total recorded issues (sample): ' + data.length + ' | unresolved: ' + unresolved);
      Object.entries(byType).sort((a, b) => b[1] - a[1]).forEach(([t, n]) => line(`       ${t}: ${n}`));
      line('     newest issue at: ' + data[0].created_at);
    }
  }

  // 3. Webhook effectiveness over time -------------------------------------
  line('\n3. Webhook effectiveness (payment_method=razorpay)');
  const totalRzp = await countWhere('orders', (q) => q.eq('payment_method', 'razorpay'));
  const hasWV = await columnExists('orders', 'webhook_verified');
  if (totalRzp.error) {
    warn('count failed: ' + totalRzp.error.message);
  } else {
    line('     all-time razorpay orders: ' + totalRzp.count);
    if (hasWV) {
      const wvAll = await countWhere('orders', (q) => q.eq('payment_method', 'razorpay').eq('webhook_verified', true));
      line('     all-time webhook_verified=true: ' + (wvAll.count ?? 'n/a'));
      for (const d of [14, 3]) {
        const since = daysAgoIso(d);
        const tot = await countWhere('orders', (q) => q.eq('payment_method', 'razorpay').gte('order_date', since));
        const wv = await countWhere('orders', (q) => q.eq('payment_method', 'razorpay').eq('webhook_verified', true).gte('order_date', since));
        const t = tot.count || 0, w = wv.count || 0;
        const pct = t ? Math.round((w / t) * 100) : 0;
        line(`     last ${d}d: razorpay=${t}, webhook_verified=${w} (${pct}%)`);
        if (t >= 5 && pct < 40) warn(`      -> webhook creating <40% of recent orders; browser callback is carrying the load.`);
      }
    }
  }

  // 4. webhook_events volume -----------------------------------------------
  line('\n4. webhook_events volume (did deliveries get recorded?)');
  if (hasWebhookEvents) {
    const all = await countWhere('webhook_events');
    const recent = await countWhere('webhook_events', (q) => q.gte('processed_at', daysAgoIso(7)));
    line('     all-time: ' + (all.count ?? 'n/a') + ' | last 7d: ' + (recent.count ?? 'n/a'));
    if ((all.count || 0) === 0) bad('No webhook_events ever recorded -> webhook endpoint likely never reached/verified.');
  }

  // 5. Stuck intents pool ---------------------------------------------------
  line('\n5. Payment intents never finalized (status=pending)');
  const pendTotal = await countWhere('pending_orders', (q) => q.eq('status', 'pending'));
  const staleCut = daysAgoIso(0) && new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const stale = await countWhere('pending_orders', (q) => q.eq('status', 'pending').lt('created_at', staleCut));
  const stale7 = await countWhere('pending_orders', (q) => q.eq('status', 'pending').lt('created_at', new Date(Date.now() - 15 * 60 * 1000).toISOString()).gte('created_at', daysAgoIso(7)));
  line('     pending total: ' + (pendTotal.count ?? 'n/a'));
  line('     pending > 15min old: ' + (stale.count ?? 'n/a') + '  (mostly abandoned checkouts; a subset may be captured-but-lost)');
  line('     pending > 15min old AND within last 7d: ' + (stale7.count ?? 'n/a') + '  (freshest recovery candidates)');

  // 6. pending_orders payment_type breakdown of recent stale pool ----------
  line('\n6. Recent stale pending intents by payment_type (last 7d)');
  {
    const { data, error } = await supabase
      .from('pending_orders')
      .select('payment_type, created_at, razorpay_order_id')
      .eq('status', 'pending')
      .lt('created_at', new Date(Date.now() - 15 * 60 * 1000).toISOString())
      .gte('created_at', daysAgoIso(7))
      .order('created_at', { ascending: false })
      .limit(1000);
    if (error) {
      warn('could not sample: ' + error.message);
    } else {
      const byType = {};
      for (const r of data) { const k = r.payment_type || '(null=prepaid)'; byType[k] = (byType[k] || 0) + 1; }
      Object.entries(byType).sort((a, b) => b[1] - a[1]).forEach(([t, n]) => line(`       ${t}: ${n}`));
      if (data[0]) line('     newest stale intent id: ' + String(data[0].razorpay_order_id).slice(0, 14) + '... @ ' + data[0].created_at);
    }
  }

  line('\n============================================================');
  line(' Done. (No data was modified.)');
  line('============================================================\n');
  process.exit(0);
})().catch((e) => {
  console.error('Diagnostic error:', e.message);
  process.exit(1);
});
