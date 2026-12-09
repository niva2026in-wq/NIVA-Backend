// Temp diagnostic: show the latest orders + whether each has a delivery OTP.
require('dotenv').config();
const { getSupabase } = require('../lib/supabase');
(async () => {
  const s = getSupabase();
  const { data: orders, error } = await s
    .from('orders')
    .select('id, order_number, delivery_type, status, restaurant_id, customer_id, partner_name, partner_phone, created_at')
    .order('created_at', { ascending: false })
    .limit(6);
  if (error) { console.log('orders error:', error.message); process.exit(1); }

  const ids = orders.map(o => o.id);
  const { data: otps } = await s
    .from('delivery_otps')
    .select('order_id, otp_code, verified_at, attempts')
    .in('order_id', ids);
  const byOrder = new Map((otps || []).map(r => [r.order_id, r]));

  console.log('\n=== Latest orders ===');
  for (const o of orders) {
    const otp = byOrder.get(o.id);
    console.log(
      `\n#${o.order_number || o.id.slice(0,8)}  type=${o.delivery_type}  status=${o.status}` +
      `  restaurant=${o.restaurant_id ? 'yes' : 'none'}  customer=${o.customer_id ? o.customer_id.slice(0,8) : 'NULL'}` +
      `\n   partner=${o.partner_name || '-'} (${o.partner_phone || '-'})` +
      `\n   delivery_otp=${otp ? otp.otp_code + (otp.verified_at ? ' [verified]' : '') : 'NONE'}`
    );
  }
  process.exit(0);
})();
