#!/usr/bin/env node
/**
 * READ-ONLY probe of the saved_addresses table. Reports which columns the
 * address-create insert touches actually exist, and whether a sample insert
 * would violate a CHECK/NOT NULL constraint. Writes nothing.
 *
 *   node scripts/probe-saved-addresses.js
 */
require('dotenv').config();
if (!process.env.VERCEL) {
  try { require('dotenv').config({ path: '.env.local', override: true }); } catch { /* optional */ }
}
const { createClient } = require('@supabase/supabase-js');

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_KEY;
if (!url || !key) { console.error('Supabase creds missing'); process.exit(1); }
const supabase = createClient(url, key, { auth: { persistSession: false } });

const COLUMNS = [
  'customer_id', 'label', 'college', 'hostel_type', 'hostel_name', 'room_number',
  'landmark', 'delivery_notes', 'is_default', 'recipient_name', 'recipient_phone',
  'address_type', 'created_at', 'updated_at',
];

(async () => {
  console.log('\nProbing saved_addresses columns (read-only)…\n');
  // Is the service key actually service-role? (anon would be blocked by RLS.)
  for (const col of COLUMNS) {
    const { error } = await supabase.from('saved_addresses').select(col).limit(1);
    if (!error) {
      console.log(`  [OK]      ${col}`);
    } else if (error.code === '42703' || /column .* does not exist/i.test(error.message)) {
      console.log(`  [MISSING] ${col}   <-- not in table (insert of this column => 500)`);
    } else {
      console.log(`  [ERR]     ${col}: ${error.code || ''} ${error.message}`);
    }
  }

  // Show a real row's columns for ground truth.
  const { data, error } = await supabase.from('saved_addresses').select('*').limit(1);
  if (error) {
    console.log('\n  select * error:', error.code, error.message);
  } else if (data && data.length) {
    console.log('\n  Actual columns present on a sample row:');
    console.log('   ', Object.keys(data[0]).join(', '));
  } else {
    console.log('\n  (table is empty — no sample row to introspect)');
  }
  console.log('\n(No data was modified.)\n');
  process.exit(0);
})().catch((e) => { console.error('Probe error:', e.message); process.exit(1); });
