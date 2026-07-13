/**
 * Script to create or update a delivery partner account.
 *
 * Usage: node create-partner.js
 * Edit the CONFIG object below to set partner details.
 *
 * This script:
 *   1. Creates a Supabase Auth user (email = phone@partner.com)
 *   2. Upserts a row in the partners table with supabase_id, gender, etc.
 *
 * IMPORTANT: Supabase handles password hashing internally — do NOT bcrypt first.
 * IMPORTANT: gender MUST be set ('male' | 'female') for the partner to receive orders.
 */

const { createClient } = require('@supabase/supabase-js');
const dotenv = require('dotenv');

dotenv.config();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ── EDIT THIS ──────────────────────────────────────────────────────────────
const CONFIG = {
  phone: '9299950587',
  password: 'fastfood123',
  name: 'Fast Food Partner',
  gender: 'male', // 'male' | 'female' — REQUIRED for hostel matching
};
// ──────────────────────────────────────────────────────────────────────────

async function createPartner() {
  const { phone, password, name, gender } = CONFIG;
  const email = `${phone}@partner.com`;

  console.log(`Creating partner: ${name} (${phone}) [gender: ${gender}]`);

  // 1. Create / fetch Supabase Auth user
  let supabaseUserId = null;

  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { name, phone, role: 'partner', gender },
    app_metadata: { role: 'partner' },
  });

  if (authError) {
    if (authError.message.includes('already been registered')) {
      console.log('Auth user already exists — fetching ID...');
      const { data: { users } } = await supabase.auth.admin.listUsers();
      const existing = users?.find((u) => u.email === email);
      if (existing) {
        supabaseUserId = existing.id;
        await supabase.auth.admin.updateUserById(supabaseUserId, {
          password,
          user_metadata: { name, phone, role: 'partner', gender },
          app_metadata: { role: 'partner' },
        });
        console.log('Updated existing Auth user:', supabaseUserId);
      }
    } else {
      console.error('Auth error:', authError.message);
      return;
    }
  } else {
    supabaseUserId = authData.user.id;
    console.log('Auth user created:', supabaseUserId);
  }

  if (!supabaseUserId) { console.error('Could not determine Supabase user ID.'); return; }

  // 2. Upsert partners row
  const partnerData = {
    supabase_id: supabaseUserId,
    name,
    phone,
    gender,
    password: '[managed_by_supabase_auth]', // sentinel — never used for auth
    is_online: false,
    lunch_slot_active: true,
    evening_slot_active: true,
    lunch_room_delivery_active: true,
    evening_room_delivery_active: true,
    fast_foods_active: true,
    biryani_active: true,
    active: true,
    role: 'partner',
  };

  const { data: existing } = await supabase.from('partners').select('id').eq('phone', phone).maybeSingle();

  let result;
  if (existing) {
    ({ data: result } = await supabase.from('partners').update(partnerData).eq('phone', phone).select().single());
    console.log('Partner row updated:', result?.id);
  } else {
    ({ data: result } = await supabase.from('partners').insert([partnerData]).select().single());
    console.log('Partner row created:', result?.id);
  }

  console.log('\n✅ Partner setup complete!');
  console.log(`  Name:    ${name}`);
  console.log(`  Phone:   ${phone}`);
  console.log(`  Email:   ${email}`);
  console.log(`  Gender:  ${gender}`);
  console.log(`  Auth ID: ${supabaseUserId}`);
}

createPartner().catch(console.error);
