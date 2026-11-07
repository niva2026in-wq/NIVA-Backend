/**
 * Admin Analytics Router
 *
 * Mounted at /api/admin/analytics
 * Provides comprehensive analytics endpoints for the admin dashboard:
 *   - Overview statistics
 *   - College-wise analytics
 *   - Restaurant-wise analytics
 *   - NIVA Foods vs NIVA Deliveries comparison
 *   - Delivery partner performance & rankings
 *   - Restaurant performance & rankings
 *   - Settlement management
 */
const express = require('express');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

// All routes require admin authentication
router.use(authenticateToken, requireRole('admin'));

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Tier-based partner earning. Mirrors partnerManagement.js and the mobile app.
 * 1-2 packets → ₹15, 3-4 → ₹30, 5-6 → ₹35, 7-8 → ₹40, 9+ → ₹45
 */
function calcPartnerEarning(packets) {
  const n = parseInt(packets) || 1;
  if (n <= 2) return 15;
  if (n <= 4) return 30;
  if (n <= 6) return 35;
  if (n <= 8) return 40;
  return 45;
}

/**
 * Resolve the actual earning for an order, ignoring the legacy ₹20 default
 * that was hardcoded before the tier system was introduced.
 */
function resolveEarning(partnerAmountRaw, packets) {
  const stored = parseFloat(partnerAmountRaw);
  if (stored > 0 && stored !== 20) return stored;
  return calcPartnerEarning(packets);
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // +05:30

/**
 * Resolve an inclusive [fromISO, toISO] window from query params.
 * Supports ?days=N (last N days, IST-anchored) OR explicit ?dateFrom/?dateTo.
 * Returns { fromISO, toISO } where either may be null (no bound).
 */
function resolveDateRange({ days, dateFrom, dateTo }) {
  if (dateFrom || dateTo) {
    return { fromISO: dateFrom || null, toISO: dateTo || null };
  }
  const n = parseInt(days, 10);
  if (Number.isFinite(n) && n > 0) {
    // Start of the day N-1 days ago in IST, through now.
    const nowIst = new Date(Date.now() + IST_OFFSET_MS);
    const y = nowIst.getUTCFullYear();
    const m = nowIst.getUTCMonth();
    const d = nowIst.getUTCDate();
    const startIstMidnightUtc = new Date(Date.UTC(y, m, d) - IST_OFFSET_MS - (n - 1) * 86400000);
    return { fromISO: startIstMidnightUtc.toISOString(), toISO: null };
  }
  return { fromISO: null, toISO: null };
}

/**
 * Page through all rows for a Supabase query builder factory to avoid the
 * default 1000-row cap silently truncating analytics aggregates at scale.
 * `makeQuery(from, to)` must return a range-bounded query.
 */
async function fetchAllRows(makeQuery, pageSize = 1000, maxRows = 200000) {
  let all = [];
  let from = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const to = from + pageSize - 1;
    const { data, error } = await makeQuery(from, to);
    if (error) throw error;
    const batch = data || [];
    all = all.concat(batch);
    if (batch.length < pageSize || all.length >= maxRows) break;
    from += pageSize;
  }
  return all;
}

const { CANCELLED_STATUSES, orderFoodValue, computeRevenue } = require('../lib/analyticsRevenue');

// ─── GET /overview ──────────────────────────────────────────────────────────
router.get('/overview', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { fromISO, toISO } = resolveDateRange(req.query);

    // Fetch ALL matching orders (paginated) with the columns needed to compute
    // a correct revenue figure. We page to avoid the 1000-row default cap that
    // would otherwise silently understate totals.
    const selectCols = 'id, total_amount, food_amount, room_delivery_charge, cod_tax, payment_method, status, delivery_type, delivery_mode, restaurant_id, created_at, delivered_at';
    const orders = await fetchAllRows((from, to) => {
      let qb = supabase.from('orders').select(selectCols).order('created_at', { ascending: false }).range(from, to);
      if (fromISO) qb = qb.gte('created_at', fromISO);
      if (toISO) qb = qb.lte('created_at', toISO);
      return qb;
    });

    const [customersResult, restaurantsResult, partnersResult] = await Promise.all([
      supabase.from('customers').select('id', { count: 'exact', head: true }),
      supabase.from('restaurants').select('id', { count: 'exact', head: true }).eq('is_active', true),
      supabase.from('partners').select('id', { count: 'exact', head: true }).eq('active', true),
    ]);

    const deliveredOrders = orders.filter(o => o.status === 'delivered');
    const cancelledOrders = orders.filter(o => CANCELLED_STATUSES.has(o.status));
    const nivaFoodsOrders = orders.filter(o => !!o.restaurant_id);
    const nivaDeliveriesOrders = orders.filter(o => !o.restaurant_id);

    // ── Revenue definition (documented) ──────────────────────────────────────
    // Total Revenue = Gross transaction value flowing through NIVA for every
    // NON-CANCELLED order = Σ(food value) + Σ(delivery fees).
    //
    // This is the defensible, consistent definition because the raw
    // `total_amount` column means different things for prepaid (full bill) vs
    // COD (only the small online advance), so summing it understates COD orders.
    // We instead use the food value (via orderFoodValue) + the room delivery fee.
    const valid = orders.filter(o => !CANCELLED_STATUSES.has(o.status));
    const sumRevenue = (list) => list.reduce((s, o) =>
      s + orderFoodValue(o) + (parseFloat(o.room_delivery_charge) || 0), 0);

    const grossFoodValue = valid.reduce((s, o) => s + orderFoodValue(o), 0);
    const deliveryRevenue = valid.reduce((s, o) => s + (parseFloat(o.room_delivery_charge) || 0), 0);
    const totalRevenue = grossFoodValue + deliveryRevenue;

    return res.json({
      success: true,
      data: {
        totalUsers: customersResult.count || 0,
        totalRestaurants: restaurantsResult.count || 0,
        totalPartners: partnersResult.count || 0,
        totalOrders: orders.length,
        totalRevenue: Number(totalRevenue.toFixed(2)),
        grossFoodValue: Number(grossFoodValue.toFixed(2)),
        deliveryRevenue: Number(deliveryRevenue.toFixed(2)),
        totalDelivered: deliveredOrders.length,
        totalCancelled: cancelledOrders.length,
        totalPending: orders.length - deliveredOrders.length - cancelledOrders.length,
        nivaFoodsOrders: nivaFoodsOrders.length,
        nivaDeliveriesOrders: nivaDeliveriesOrders.length,
        nivaFoodsRevenue: Number(sumRevenue(nivaFoodsOrders.filter(o => !CANCELLED_STATUSES.has(o.status))).toFixed(2)),
        nivaDeliveriesRevenue: Number(sumRevenue(nivaDeliveriesOrders.filter(o => !CANCELLED_STATUSES.has(o.status))).toFixed(2)),
      }
    });
  } catch (err) {
    console.error('[Analytics] GET /overview error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch analytics overview' });
  }
});

// ─── GET /delivery-comparison ───────────────────────────────────────────────
// Room Delivery vs Normal Delivery for NIVA FOODS orders (restaurant_id set),
// plus NIVA Deliveries shown separately so the services are not conflated.
// Powers the Room vs Normal chart section. Date-scoped via ?days / ?dateFrom/To.
router.get('/delivery-comparison', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { fromISO, toISO } = resolveDateRange(req.query);

    const selectCols = 'id, total_amount, food_amount, room_delivery_charge, cod_tax, payment_method, status, delivery_type, restaurant_id, created_at';
    const orders = await fetchAllRows((from, to) => {
      let qb = supabase.from('orders').select(selectCols).order('created_at', { ascending: false }).range(from, to);
      if (fromISO) qb = qb.gte('created_at', fromISO);
      if (toISO) qb = qb.lte('created_at', toISO);
      return qb;
    });

    const blank = () => ({ orders: 0, delivered: 0, cancelled: 0, cod: 0, prepaid: 0, foodValue: 0, deliveryFee: 0 });
    const foodsRoom = blank();
    const foodsNormal = blank();
    const nivaDeliveries = blank();

    for (const o of orders) {
      const isCancelled = CANCELLED_STATUSES.has(o.status);
      let bucket;
      if (!o.restaurant_id) bucket = nivaDeliveries;                        // NIVA Deliveries service
      else if (o.delivery_type === 'room') bucket = foodsRoom;              // NIVA Foods — Room
      else bucket = foodsNormal;                                           // NIVA Foods — Normal

      bucket.orders += 1;
      if (o.status === 'delivered') bucket.delivered += 1;
      if (isCancelled) { bucket.cancelled += 1; continue; }
      if (o.payment_method === 'cod') bucket.cod += 1; else bucket.prepaid += 1;
      bucket.foodValue += orderFoodValue(o);
      bucket.deliveryFee += parseFloat(o.room_delivery_charge) || 0;
    }

    const round = (b) => ({ ...b, foodValue: Number(b.foodValue.toFixed(2)), deliveryFee: Number(b.deliveryFee.toFixed(2)) });
    const totalFoods = foodsRoom.orders + foodsNormal.orders;

    return res.json({
      success: true,
      data: {
        room: round(foodsRoom),
        normal: round(foodsNormal),
        nivaDeliveries: round(nivaDeliveries),
        roomPct: totalFoods > 0 ? Number(((foodsRoom.orders / totalFoods) * 100).toFixed(1)) : 0,
        normalPct: totalFoods > 0 ? Number(((foodsNormal.orders / totalFoods) * 100).toFixed(1)) : 0,
      },
    });
  } catch (err) {
    console.error('[Analytics] GET /delivery-comparison error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch delivery comparison' });
  }
});

// ─── GET /delivery-comparison-by-date ───────────────────────────────────────
// Time-series of Room vs Normal NIVA Foods order counts per day for the chart.
router.get('/delivery-comparison-by-date', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { fromISO, toISO } = resolveDateRange(req.query.days ? req.query : { days: 30 });

    const orders = await fetchAllRows((from, to) => {
      let qb = supabase.from('orders')
        .select('id, delivery_type, restaurant_id, status, created_at')
        .order('created_at', { ascending: true }).range(from, to);
      if (fromISO) qb = qb.gte('created_at', fromISO);
      if (toISO) qb = qb.lte('created_at', toISO);
      return qb;
    });

    const byDate = {};
    for (const o of orders) {
      if (!o.created_at) continue;
      // Bucket by IST calendar day.
      const istDay = new Date(new Date(o.created_at).getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
      if (!byDate[istDay]) byDate[istDay] = { date: istDay, room: 0, normal: 0 };
      if (!o.restaurant_id) continue; // NIVA Deliveries excluded from Foods room/normal split
      if (o.delivery_type === 'room') byDate[istDay].room += 1;
      else byDate[istDay].normal += 1;
    }

    return res.json({ success: true, data: Object.values(byDate) });
  } catch (err) {
    console.error('[Analytics] GET /delivery-comparison-by-date error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch delivery comparison by date' });
  }
});

// ─── GET /orders-by-date ────────────────────────────────────────────────────
router.get('/orders-by-date', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { fromISO, toISO } = resolveDateRange(req.query.days || req.query.dateFrom ? req.query : { days: 30 });

    const orders = await fetchAllRows((from, to) => {
      let qb = supabase.from('orders')
        .select('id, total_amount, food_amount, room_delivery_charge, cod_tax, payment_method, status, delivery_type, restaurant_id, created_at')
        .order('created_at', { ascending: true }).range(from, to);
      if (fromISO) qb = qb.gte('created_at', fromISO);
      if (toISO) qb = qb.lte('created_at', toISO);
      return qb;
    });

    // Group by IST calendar day. Revenue uses the SAME definition as /overview
    // (food value + delivery fee for non-cancelled orders) so charts and cards agree.
    const byDate = {};
    orders.forEach(order => {
      if (!order.created_at) return;
      const date = new Date(new Date(order.created_at).getTime() + IST_OFFSET_MS).toISOString().split('T')[0];
      if (!byDate[date]) byDate[date] = { date, orders: 0, revenue: 0, delivered: 0, cancelled: 0, nivaFoods: 0, nivaDeliveries: 0 };
      byDate[date].orders++;
      if (order.status === 'delivered') byDate[date].delivered++;
      if (CANCELLED_STATUSES.has(order.status)) byDate[date].cancelled++;
      else byDate[date].revenue += orderFoodValue(order) + (parseFloat(order.room_delivery_charge) || 0);
      if (order.restaurant_id) byDate[date].nivaFoods++;
      else byDate[date].nivaDeliveries++;
    });

    Object.values(byDate).forEach(d => { d.revenue = Number(d.revenue.toFixed(2)); });
    return res.json({ success: true, data: Object.values(byDate) });
  } catch (err) {
    console.error('[Analytics] GET /orders-by-date error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders by date' });
  }
});

// ─── GET /college-stats ─────────────────────────────────────────────────────
router.get('/college-stats', async (req, res) => {
  try {
    const supabase = getSupabase();

    const { data: customers, error: custErr } = await supabase
      .from('customers')
      .select('college');

    if (custErr) throw custErr;

    const { data: orders, error: ordErr } = await supabase
      .from('orders')
      .select('customer_college, total_amount, status, restaurant_id');

    if (ordErr) throw ordErr;

    // Group by college
    const colleges = {};
    (customers || []).forEach(c => {
      const col = c.college || 'Unknown';
      if (!colleges[col]) colleges[col] = { college: col, users: 0, orders: 0, revenue: 0, delivered: 0 };
      colleges[col].users++;
    });

    (orders || []).forEach(o => {
      const col = o.customer_college || 'Unknown';
      if (!colleges[col]) colleges[col] = { college: col, users: 0, orders: 0, revenue: 0, delivered: 0 };
      colleges[col].orders++;
      colleges[col].revenue += parseFloat(o.total_amount) || 0;
      if (o.status === 'delivered') colleges[col].delivered++;
    });

    return res.json({ success: true, data: Object.values(colleges).sort((a, b) => b.orders - a.orders) });
  } catch (err) {
    console.error('[Analytics] GET /college-stats error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch college stats' });
  }
});

// ─── GET /restaurant-stats ──────────────────────────────────────────────────
router.get('/restaurant-stats', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { restaurantId, days } = req.query;

    const { data: restaurants, error: restErr } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location, is_active');

    if (restErr) throw restErr;

    // Build orders query — include food_amount and cod_tax so we can compute
    // restaurant revenue as food value only (excluding NIVA's delivery fee + 2% commission)
    let ordersQuery = supabase.from('orders').select('id, total_amount, food_amount, cod_tax, payment_method, status, restaurant_id, items, created_at, delivered_at');
    if (restaurantId) {
      ordersQuery = ordersQuery.eq('restaurant_id', restaurantId);
    } else {
      ordersQuery = ordersQuery.not('restaurant_id', 'is', null);
    }
    // Date range filter — mirrors the dateRange selector in the admin UI
    if (days && parseInt(days) > 0) {
      const fromDate = new Date();
      fromDate.setDate(fromDate.getDate() - parseInt(days));
      ordersQuery = ordersQuery.gte('created_at', fromDate.toISOString());
    }

    const { data: orders, error: ordErr } = await ordersQuery;
    if (ordErr) throw ordErr;

    // Group by restaurant
    const stats = {};
    (restaurants || []).forEach(r => {
      stats[r.id] = {
        id: r.id, name: r.name, cuisine: r.cuisine, location: r.location,
        isActive: r.is_active, orders: 0, revenue: 0, delivered: 0,
        cancelled: 0, avgOrderValue: 0, totalPackets: 0,
      };
    });

    (orders || []).forEach(o => {
      if (!o.restaurant_id || !stats[o.restaurant_id]) return;
      const s = stats[o.restaurant_id];
      s.orders++;

      // Revenue = food order value only (what the restaurant earns)
      // For COD orders: food_amount is the food value; total_amount is only NIVA's charge.
      // For Prepaid: food_amount is now stored correctly for new orders.
      //   For older prepaid orders where food_amount = 0, derive it:
      //   total_amount = food + room_delivery_charge + 2% GST → food = (total - del) / 1.02
      if (o.payment_method === 'cod') {
        // food_amount holds the restaurant's food value — exclude NIVA's delivery+2%
        s.revenue += parseFloat(o.food_amount) || 0;
      } else {
        const foodAmt = parseFloat(o.food_amount);
        if (foodAmt > 0) {
          // New orders: food_amount is set correctly
          s.revenue += foodAmt;
        } else {
          // Older prepaid orders: derive food from total_amount by removing delivery fee + 2% GST
          const tot = parseFloat(o.total_amount) || 0;
          const del = parseFloat(o.room_delivery_charge) || 0;
          const tax = parseFloat(o.cod_tax) || 0;
          const afterDel = tot - del - tax;
          s.revenue += Math.max(0, Math.round((afterDel / 1.02) * 100) / 100);
        }
      }

      if (o.status === 'delivered') s.delivered++;
      if (o.status === 'cancelled') s.cancelled++;

      // Count total item quantities as "packets" — number of individual items ordered
      try {
        const items = typeof o.items === 'string' ? JSON.parse(o.items) : (o.items || []);
        s.totalPackets += items.reduce((sum, item) => sum + (parseInt(item.quantity) || 1), 0);
      } catch { /* ignore parse errors */ }
    });

    Object.values(stats).forEach(s => {
      s.avgOrderValue = s.orders > 0 ? Number((s.revenue / s.orders).toFixed(2)) : 0;
      s.revenue = Number(s.revenue.toFixed(2));
      s.totalPackets = s.totalPackets;
    });

    const result = Object.values(stats).sort((a, b) => b.revenue - a.revenue);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Analytics] GET /restaurant-stats error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch restaurant stats' });
  }
});

// ─── GET /restaurant-daily/:restaurantId ────────────────────────────────────
router.get('/restaurant-daily/:restaurantId', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { restaurantId } = req.params;
    const { days = 30 } = req.query;
    const fromDate = new Date();
    fromDate.setDate(fromDate.getDate() - parseInt(days));

    const { data: orders, error } = await supabase
      .from('orders')
      .select('id, total_amount, status, created_at')
      .eq('restaurant_id', restaurantId)
      .gte('created_at', fromDate.toISOString())
      .order('created_at', { ascending: true });

    if (error) throw error;

    const byDate = {};
    (orders || []).forEach(o => {
      const date = o.created_at.split('T')[0];
      if (!byDate[date]) byDate[date] = { date, orders: 0, revenue: 0, delivered: 0, cancelled: 0 };
      byDate[date].orders++;
      byDate[date].revenue += parseFloat(o.total_amount) || 0;
      if (o.status === 'delivered') byDate[date].delivered++;
      if (o.status === 'cancelled') byDate[date].cancelled++;
    });

    return res.json({ success: true, data: Object.values(byDate) });
  } catch (err) {
    console.error('[Analytics] GET /restaurant-daily error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch restaurant daily stats' });
  }
});

// ─── GET /partner-rankings ──────────────────────────────────────────────────
router.get('/partner-rankings', async (req, res) => {
  try {
    const supabase = getSupabase();

    const { data: partners, error: partErr } = await supabase
      .from('partners')
      .select('id, name, phone, gender, is_online, active, created_at');

    if (partErr) throw partErr;

    const { data: orders, error: ordErr } = await supabase
      .from('orders')
      .select('id, total_amount, status, assigned_partner_id, partner_amount, number_of_packets, created_at, delivered_at, taken_at')
      .not('assigned_partner_id', 'is', null);

    if (ordErr) throw ordErr;

    const rankings = {};
    (partners || []).filter(p => p.active).forEach(p => {
      rankings[p.id] = {
        id: p.id, name: p.name, phone: p.phone, gender: p.gender,
        isOnline: p.is_online, totalOrders: 0, deliveredOrders: 0,
        totalEarnings: 0, avgDeliveryTime: 0, deliveryTimes: [],
        todayOrders: 0, weekOrders: 0, monthOrders: 0,
      };
    });

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const weekStart = new Date(now.getTime() - 7 * 86400000).toISOString();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

    (orders || []).forEach(o => {
      const pid = o.assigned_partner_id;
      if (!rankings[pid]) return;
      rankings[pid].totalOrders++;
      if (o.status === 'delivered') {
        rankings[pid].deliveredOrders++;
        const earning = resolveEarning(o.partner_amount, o.number_of_packets);
        rankings[pid].totalEarnings += earning;
        if (o.delivered_at && o.taken_at) {
          const diff = (new Date(o.delivered_at) - new Date(o.taken_at)) / 60000;
          if (diff > 0 && diff < 300) rankings[pid].deliveryTimes.push(diff);
        }
      }
      if (o.created_at >= todayStart) rankings[pid].todayOrders++;
      if (o.created_at >= weekStart) rankings[pid].weekOrders++;
      if (o.created_at >= monthStart) rankings[pid].monthOrders++;
    });

    Object.values(rankings).forEach(r => {
      r.acceptanceRate = r.totalOrders > 0 ? Number(((r.deliveredOrders / r.totalOrders) * 100).toFixed(1)) : 0;
      r.avgDeliveryTime = r.deliveryTimes.length > 0 ? Number((r.deliveryTimes.reduce((a, b) => a + b, 0) / r.deliveryTimes.length).toFixed(1)) : 0;
      r.totalEarnings = Number(r.totalEarnings.toFixed(2));
      delete r.deliveryTimes;
    });

    const result = Object.values(rankings).sort((a, b) => b.deliveredOrders - a.deliveredOrders);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Analytics] GET /partner-rankings error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch partner rankings' });
  }
});

// ─── GET /restaurant-rankings ───────────────────────────────────────────────
router.get('/restaurant-rankings', async (req, res) => {
  try {
    const supabase = getSupabase();

    const { data: restaurants, error: restErr } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location, is_active');

    if (restErr) throw restErr;

    const { data: orders, error: ordErr } = await supabase
      .from('orders')
      .select('id, total_amount, status, restaurant_id, created_at, taken_at, delivered_at')
      .not('restaurant_id', 'is', null);

    if (ordErr) throw ordErr;

    const rankings = {};
    (restaurants || []).filter(r => r.is_active).forEach(r => {
      rankings[r.id] = {
        id: r.id, name: r.name, cuisine: r.cuisine, location: r.location,
        totalOrders: 0, deliveredOrders: 0, cancelledOrders: 0, revenue: 0,
        avgOrderValue: 0, prepTimes: [],
      };
    });

    (orders || []).forEach(o => {
      if (!o.restaurant_id || !rankings[o.restaurant_id]) return;
      const r = rankings[o.restaurant_id];
      r.totalOrders++;
      r.revenue += parseFloat(o.total_amount) || 0;
      if (o.status === 'delivered') r.deliveredOrders++;
      if (o.status === 'cancelled') r.cancelledOrders++;
    });

    Object.values(rankings).forEach(r => {
      r.avgOrderValue = r.totalOrders > 0 ? Number((r.revenue / r.totalOrders).toFixed(2)) : 0;
      r.revenue = Number(r.revenue.toFixed(2));
      r.completionRate = r.totalOrders > 0 ? Number(((r.deliveredOrders / r.totalOrders) * 100).toFixed(1)) : 0;
      delete r.prepTimes;
    });

    const result = Object.values(rankings).sort((a, b) => b.revenue - a.revenue);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Analytics] GET /restaurant-rankings error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch restaurant rankings' });
  }
});

// ─── GET /comparison ────────────────────────────────────────────────────────
router.get('/comparison', async (req, res) => {
  try {
    const supabase = getSupabase();
    // days=0 (or absent) → all-time; otherwise last N days (IST-anchored).
    const { fromISO, toISO } = resolveDateRange(req.query.days !== undefined ? req.query : { days: 30 });

    let cmpQuery = supabase
      .from('orders')
      .select('id, total_amount, status, restaurant_id, delivery_mode, created_at, delivered_at, taken_at');
    if (fromISO) cmpQuery = cmpQuery.gte('created_at', fromISO);
    if (toISO) cmpQuery = cmpQuery.lte('created_at', toISO);
    const { data: orders, error } = await cmpQuery;

    if (error) throw error;

    const nivaFoods = { orders: 0, revenue: 0, delivered: 0, cancelled: 0, deliveryTimes: [] };
    const nivaDeliveries = { orders: 0, revenue: 0, delivered: 0, cancelled: 0, deliveryTimes: [] };

    (orders || []).forEach(o => {
      const target = o.restaurant_id ? nivaFoods : nivaDeliveries;
      target.orders++;
      target.revenue += parseFloat(o.total_amount) || 0;
      if (o.status === 'delivered') {
        target.delivered++;
        if (o.delivered_at && o.taken_at) {
          const diff = (new Date(o.delivered_at) - new Date(o.taken_at)) / 60000;
          if (diff > 0 && diff < 300) target.deliveryTimes.push(diff);
        }
      }
      if (o.status === 'cancelled') target.cancelled++;
    });

    const formatResult = (data) => ({
      orders: data.orders,
      revenue: Number(data.revenue.toFixed(2)),
      delivered: data.delivered,
      cancelled: data.cancelled,
      completionRate: data.orders > 0 ? Number(((data.delivered / data.orders) * 100).toFixed(1)) : 0,
      cancellationRate: data.orders > 0 ? Number(((data.cancelled / data.orders) * 100).toFixed(1)) : 0,
      avgDeliveryTime: data.deliveryTimes.length > 0 ? Number((data.deliveryTimes.reduce((a, b) => a + b, 0) / data.deliveryTimes.length).toFixed(1)) : 0,
    });

    return res.json({
      success: true,
      data: { nivaFoods: formatResult(nivaFoods), nivaDeliveries: formatResult(nivaDeliveries) }
    });
  } catch (err) {
    console.error('[Analytics] GET /comparison error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch comparison data' });
  }
});

// ─── GET /settlements ───────────────────────────────────────────────────────
router.get('/settlements', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { type } = req.query; // 'restaurant' or 'partner'

    // Valid order statuses for settlement calculation.
    // An order is counted once it has been successfully placed (payment confirmed)
    // regardless of whether it has been delivered yet.
    const VALID_SETTLEMENT_STATUSES = [
      'placed', 'taken', 'preparing', 'prepared', 'arrived_at_campus',
      'ready_for_pickup', 'picked_up', 'out_for_delivery', 'delivered'
    ];

    if (type === 'partner') {
      const { data: partners, error: pErr } = await supabase
        .from('partners')
        .select('id, name, phone, gender, active');
      if (pErr) throw pErr;

      const { data: orders, error: oErr } = await supabase
        .from('orders')
        .select('id, total_amount, partner_amount, room_delivery_charge, status, assigned_partner_id, delivered_at, number_of_packets')
        .in('status', VALID_SETTLEMENT_STATUSES)
        .not('assigned_partner_id', 'is', null);
      if (oErr) throw oErr;

      const settlements = {};
      (partners || []).filter(p => p.active).forEach(p => {
        settlements[p.id] = {
          id: p.id, name: p.name, phone: p.phone, gender: p.gender,
          totalEarnings: 0, pendingSettlement: 0, settledAmount: 0,
          orderCount: 0, deliveredCount: 0, activeCount: 0,
        };
      });

      (orders || []).forEach(o => {
        if (!settlements[o.assigned_partner_id]) return;
        // Use tier-based calculation, treating the legacy ₹20 default as unset
        const earning = resolveEarning(o.partner_amount, o.number_of_packets);
        settlements[o.assigned_partner_id].totalEarnings += earning;
        settlements[o.assigned_partner_id].pendingSettlement += earning;
        settlements[o.assigned_partner_id].orderCount++;
        if (o.status === 'delivered') settlements[o.assigned_partner_id].deliveredCount++;
        else settlements[o.assigned_partner_id].activeCount++;
      });

      Object.values(settlements).forEach(s => {
        s.totalEarnings = Number(s.totalEarnings.toFixed(2));
        s.pendingSettlement = Number(s.pendingSettlement.toFixed(2));
      });

      return res.json({ success: true, data: Object.values(settlements).sort((a, b) => b.totalEarnings - a.totalEarnings) });
    }

    // Restaurant settlements — include all valid placed orders, not just delivered
    const { data: restaurants, error: rErr } = await supabase
      .from('restaurants')
      .select('id, name, cuisine, location, is_active');
    if (rErr) throw rErr;

    const { data: orders, error: oErr } = await supabase
      .from('orders')
      .select('id, total_amount, food_amount, room_delivery_charge, status, restaurant_id, delivered_at')
      .in('status', VALID_SETTLEMENT_STATUSES)
      .not('restaurant_id', 'is', null);
    if (oErr) throw oErr;

    const settlements = {};
    (restaurants || []).forEach(r => {
      settlements[r.id] = {
        id: r.id, name: r.name, cuisine: r.cuisine, isActive: r.is_active,
        totalEarnings: 0, pendingSettlement: 0, settledAmount: 0,
        orderCount: 0, deliveredCount: 0, activeCount: 0,
      };
    });

    (orders || []).forEach(o => {
      if (!o.restaurant_id || !settlements[o.restaurant_id]) return;
      const earning = parseFloat(o.food_amount) || parseFloat(o.total_amount) || 0;
      settlements[o.restaurant_id].totalEarnings += earning;
      settlements[o.restaurant_id].pendingSettlement += earning;
      settlements[o.restaurant_id].orderCount++;
      if (o.status === 'delivered') settlements[o.restaurant_id].deliveredCount++;
      else settlements[o.restaurant_id].activeCount++;
    });

    Object.values(settlements).forEach(s => {
      s.totalEarnings = Number(s.totalEarnings.toFixed(2));
      s.pendingSettlement = Number(s.pendingSettlement.toFixed(2));
    });

    return res.json({ success: true, data: Object.values(settlements).sort((a, b) => b.totalEarnings - a.totalEarnings) });
  } catch (err) {
    console.error('[Analytics] GET /settlements error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch settlements' });
  }
});

// ─── GET /partners-list ─────────────────────────────────────────────────────
// Returns the list of active delivery partners for the admin dropdown filter.
// Using the backend (service-role key) bypasses the RLS policy that prevents
// the admin's anon key from reading the partners table directly.
router.get('/partners-list', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('partners')
      .select('id, name, phone, gender, active, is_online')
      .eq('active', true)
      .order('name', { ascending: true });
    if (error) throw error;
    return res.json({ success: true, partners: data || [] });
  } catch (err) {
    console.error('[Analytics] GET /partners-list error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch partners list.' });
  }
});

// ─── GET /orders-search ─────────────────────────────────────────────────────
router.get('/orders-search', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { q, status, deliveryType, restaurantId, partnerId, dateFilter, paymentMethod, limit = 100, offset = 0 } = req.query;

    let query = supabase
      .from('orders')
      .select('*')
      .order('created_at', { ascending: false })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);

    if (status && status !== 'all') query = query.eq('status', status);
    if (deliveryType && deliveryType !== 'all') query = query.eq('delivery_type', deliveryType);

    // Restaurant filter
    if (restaurantId && restaurantId !== 'all') {
      if (restaurantId === 'none_niva_deliveries') {
        query = query.is('restaurant_id', null);
      } else {
        query = query.eq('restaurant_id', restaurantId);
      }
    }

    // Partner filter — filter by assigned_partner_id
    if (partnerId && partnerId !== 'all') {
      query = query.eq('assigned_partner_id', partnerId);
    }

    // Payment method filter — 'cod' or 'razorpay' (prepaid)
    // Uses the authoritative orders.payment_method column stored at order creation.
    if (paymentMethod && paymentMethod !== 'all') {
      if (paymentMethod === 'cod') {
        query = query.eq('payment_method', 'cod');
      } else if (paymentMethod === 'prepaid') {
        // Prepaid = any payment_method that is NOT 'cod'
        // (covers 'razorpay' and any future prepaid methods)
        query = query.neq('payment_method', 'cod');
      }
    }

    // Date filter — uses IST (UTC+5:30) timezone for day boundaries
    // This ensures "today" and date picker match what the admin sees locally in India.
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // +5:30 in ms

    if (dateFilter === 'today') {
      // Get current IST date
      const nowUtc = Date.now();
      const nowIst = new Date(nowUtc + IST_OFFSET_MS);
      const yyyy  = nowIst.getUTCFullYear();
      const mm    = String(nowIst.getUTCMonth() + 1).padStart(2, '0');
      const dd    = String(nowIst.getUTCDate()).padStart(2, '0');
      // Midnight IST = UTC - 5:30
      const dayStartUtc = new Date(`${yyyy}-${mm}-${dd}T00:00:00+05:30`);
      const dayEndUtc   = new Date(`${yyyy}-${mm}-${dd}T23:59:59.999+05:30`);
      query = query.gte('created_at', dayStartUtc.toISOString()).lte('created_at', dayEndUtc.toISOString());
    } else if (dateFilter && dateFilter !== 'all' && /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
      // Specific date from date picker (YYYY-MM-DD in IST)
      const dayStartUtc = new Date(`${dateFilter}T00:00:00+05:30`);
      const dayEndUtc   = new Date(`${dateFilter}T23:59:59.999+05:30`);
      query = query.gte('created_at', dayStartUtc.toISOString()).lte('created_at', dayEndUtc.toISOString());
    }

    if (q) {
      // Sanitize the search term to avoid breaking the .or() filter's comma-delimited
      // grammar. Commas, parentheses and control characters are stripped.
      const safeQ = String(q).replace(/[,()*]/g, ' ').trim();
      if (safeQ.length > 0) {
        // Build OR clauses across TEXT columns only.
        //
        // BUG FIX: the previous implementation included `id.ilike.%q%`. `orders.id`
        // is a UUID column and Postgres cannot apply ILIKE to a uuid — PostgREST
        // returned `operator does not exist: uuid ~~* unknown`, the route threw,
        // responded 500, and the frontend (which only renders on data.success)
        // silently showed nothing for ANY typed search. We now never ILIKE the
        // UUID; instead we match the full id with `.eq` only when the query is a
        // valid UUID.
        const clauses = [
          `order_number.ilike.%${safeQ}%`,
          `customer_name.ilike.%${safeQ}%`,
          `customer_phone.ilike.%${safeQ}%`,
          `partner_name.ilike.%${safeQ}%`,
          `payment_id.ilike.%${safeQ}%`,
        ];

        // Phone search: also try a digits-only variant so "+91 98765 43210",
        // "98765-43210" and "9876543210" all match stored phone formats, without
        // over-normalising (we still require a run of digits, not a single digit).
        const digitsOnly = safeQ.replace(/\D/g, '');
        if (digitsOnly.length >= 4 && digitsOnly !== safeQ) {
          clauses.push(`customer_phone.ilike.%${digitsOnly}%`);
        }

        // Exact id match only when the term is a complete UUID.
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(safeQ);
        if (isUuid) clauses.push(`id.eq.${safeQ}`);

        query = query.or(clauses.join(','));
      }
    }

    const { data: orders, error } = await query;
    if (error) throw error;

    // Enrich orders with restaurant name if they have a restaurant_id
    const enrichedOrders = orders || [];
    const restaurantIds = [...new Set(enrichedOrders.filter(o => o.restaurant_id).map(o => o.restaurant_id))];
    
    if (restaurantIds.length > 0) {
      const { data: restaurants } = await supabase
        .from('restaurants')
        .select('id, name, owner_phone, location')
        .in('id', restaurantIds);
      
      const restMap = {};
      (restaurants || []).forEach(r => { restMap[r.id] = r; });
      
      enrichedOrders.forEach(order => {
        if (order.restaurant_id && restMap[order.restaurant_id]) {
          order.restaurant_name = restMap[order.restaurant_id].name;
          order.restaurant_phone = restMap[order.restaurant_id].owner_phone;
          order.restaurant_location = restMap[order.restaurant_id].location;
        }
      });
    }

    // Enrich orders with partner name/phone/gender from the partners table,
    // using assigned_partner_id. Fixes the order detail "Delivery Partner"
    // section when the partner info wasn't snapshotted onto the order row.
    const partnerIds = [...new Set(enrichedOrders
      .filter(o => o.assigned_partner_id && !o.partner_name)
      .map(o => o.assigned_partner_id))];

    if (partnerIds.length > 0) {
      const { data: partnerRows } = await supabase
        .from('partners')
        .select('id, name, phone, gender')
        .in('id', partnerIds);

      const partMap = {};
      (partnerRows || []).forEach(p => { partMap[p.id] = p; });

      enrichedOrders.forEach(order => {
        if (order.assigned_partner_id && partMap[order.assigned_partner_id]) {
          const p = partMap[order.assigned_partner_id];
          if (!order.partner_name)  order.partner_name  = p.name  || null;
          if (!order.partner_phone) order.partner_phone = p.phone || null;
          if (!order.partner_gender) order.partner_gender = p.gender || null;
        }
      });
    }

    // ─── Per-order total_quantity ────────────────────────────────────────────
    // Compute total item quantity (SUM of all item.quantity values) from the
    // items JSON stored on each order. This avoids N+1 queries — all item data
    // is already embedded in the orders rows returned above.
    enrichedOrders.forEach(order => {
      try {
        const items = order.items
          ? (Array.isArray(order.items) ? order.items : JSON.parse(order.items))
          : [];
        order.total_quantity = items.reduce((sum, item) => sum + (parseInt(item.quantity, 10) || 1), 0);
      } catch {
        order.total_quantity = 0;
      }
    });

    // ─── Settlement Summary ───────────────────────────────────────────────
    // Compute summary from the filtered orders set.
    // Valid orders = all non-cancelled, non-failed statuses once a payment is confirmed.
    const VALID_STATUSES = new Set([
      'placed', 'taken', 'preparing', 'prepared', 'arrived_at_campus',
      'ready_for_pickup', 'picked_up', 'out_for_delivery', 'delivered'
    ]);

    const validOrders = enrichedOrders.filter(o => VALID_STATUSES.has(o.status));
    const totalOrders    = validOrders.length;
    // Product/food value only — excludes delivery fee and tax
    const productTotal   = validOrders.reduce((s, o) => {
      // food_amount is the product-only value (set correctly for all new orders).
      // For older prepaid orders where food_amount was not stored (= 0), derive it:
      //   total_amount = food + room_delivery_charge + 2% GST
      //   food = (total_amount - room_delivery_charge) / 1.02
      // For COD orders: food_amount is always set correctly; total_amount is only the advance.
      const food = parseFloat(o.food_amount);
      if (food > 0) return s + food;
      const tot = parseFloat(o.total_amount) || 0;
      const del = parseFloat(o.room_delivery_charge) || 0;
      const tax = parseFloat(o.cod_tax) || 0;
      if (o.payment_method === 'razorpay' || o.payment_method !== 'cod') {
        // Prepaid: total_amount includes 2% GST. Remove delivery fee then un-apply 2%.
        // Math: food = (tot - del) / 1.02  rounded to 2dp.
        const afterDel = tot - del - tax;
        return s + Math.max(0, Math.round((afterDel / 1.02) * 100) / 100);
      }
      return s + Math.max(0, tot - del - tax);
    }, 0);
    const orderTotal     = validOrders.reduce((s, o) => s + (parseFloat(o.total_amount) || 0), 0);
    const deliveryTotal  = validOrders.reduce((s, o) => s + (parseFloat(o.room_delivery_charge) || 0), 0);
    const codTaxTotal    = validOrders.reduce((s, o) => s + (parseFloat(o.cod_tax) || 0), 0);
    // Total quantity (sum of all item quantities) across valid orders in the current filter.
    // order.total_quantity was already computed per-order above from the items JSON.
    const totalQuantity  = validOrders.reduce((s, o) => s + (o.total_quantity || 0), 0);

    const summary = {
      totalOrders,
      totalQuantity,                                        // total item units across all valid orders
      productTotal:     Number(productTotal.toFixed(2)),   // food/product value only
      orderTotal:       Number(orderTotal.toFixed(2)),      // total paid by customer (food + delivery + tax)
      deliveryFeeTotal: Number(deliveryTotal.toFixed(2)),
      taxTotal:         Number(codTaxTotal.toFixed(2)),
      deliveredCount:   validOrders.filter(o => o.status === 'delivered').length,
      activeCount:      validOrders.filter(o => o.status !== 'delivered').length,
    };

    return res.json({ success: true, data: enrichedOrders, summary });
  } catch (err) {
    console.error('[Analytics] GET /orders-search error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to search orders' });
  }
});

// ─── GET /settlement-report ─────────────────────────────────────────────────
// Daily settlement report powering Admin → View Orders → Summary.
//
// Returns, for a selected date / date range (IST day boundaries):
//   • restaurant-wise settlement table (+ totals)
//   • delivery-partner-wise settlement table (+ totals)
//   • total customer-paid amount
//   • the final calculated amount (Customer Paid − Restaurant + Partner)
//
// Aggregation runs over ALL matching orders (paginated via fetchAllRows) so the
// totals are never silently truncated by a page cap. All money is accumulated
// in integer paise to avoid floating-point drift, then converted back to rupees.
//
// This is a NEW, read-only reporting endpoint. It does not modify any order,
// settlement flag, or payout workflow, and does not duplicate /orders-search
// (which is a paginated order LIST with a per-page aggregate).
const PARTNER_SETTLEMENT_RATE = 20; // ₹20 per eligible accepted order (report rate)

// Non-cancelled statuses that represent a real, settlement-eligible order.
// Mirrors VALID_SETTLEMENT_STATUSES used by /settlements. Cancelled/rejected
// (and never-created failed/abandoned payments) are excluded.
const SETTLEMENT_VALID_STATUSES = new Set([
  'placed', 'taken', 'preparing', 'prepared', 'arrived_at_campus',
  'ready_for_pickup', 'picked_up', 'out_for_delivery', 'delivered',
]);

/**
 * Resolve an inclusive [fromISO, toISO] window for the settlement report from
 * named ranges or an explicit custom range. All boundaries are IST (UTC+5:30)
 * day edges so "today"/dates match what the admin sees locally in India.
 *   dateFilter: 'today' | 'yesterday' | 'last7days' | 'last30days' | 'thismonth'
 *   dateFrom / dateTo: 'YYYY-MM-DD' (custom range, either end optional)
 * Defaults to 'today' when nothing valid is provided.
 */
function resolveSettlementRange({ dateFilter, dateFrom, dateTo }) {
  const DAY = 86400000;
  const fmt = (ms) => new Date(ms).toISOString();
  const isYmd = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

  // Explicit custom range takes precedence.
  if (isYmd(dateFrom) || isYmd(dateTo)) {
    const fromMs = isYmd(dateFrom) ? new Date(`${dateFrom}T00:00:00+05:30`).getTime() : null;
    const toMs = isYmd(dateTo) ? new Date(`${dateTo}T23:59:59.999+05:30`).getTime() : null;
    return {
      fromISO: fromMs != null ? fmt(fromMs) : null,
      toISO: toMs != null ? fmt(toMs) : null,
      label: 'Custom range',
      key: 'custom',
    };
  }

  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const y = nowIst.getUTCFullYear();
  const m = nowIst.getUTCMonth();
  const d = nowIst.getUTCDate();
  const todayStart = Date.UTC(y, m, d) - IST_OFFSET_MS; // 00:00 IST today, as UTC ms
  const todayEnd = todayStart + DAY - 1;                // 23:59:59.999 IST today

  switch (dateFilter) {
    case 'yesterday':
      return { fromISO: fmt(todayStart - DAY), toISO: fmt(todayStart - 1), label: 'Yesterday', key: 'yesterday' };
    case 'last7days':
      return { fromISO: fmt(todayStart - 6 * DAY), toISO: fmt(todayEnd), label: 'Last 7 days', key: 'last7days' };
    case 'last30days':
      return { fromISO: fmt(todayStart - 29 * DAY), toISO: fmt(todayEnd), label: 'Last 30 days', key: 'last30days' };
    case 'thismonth':
      return { fromISO: fmt(Date.UTC(y, m, 1) - IST_OFFSET_MS), toISO: fmt(todayEnd), label: 'This month', key: 'thismonth' };
    case 'today':
    default:
      return { fromISO: fmt(todayStart), toISO: fmt(todayEnd), label: 'Today', key: 'today' };
  }
}

router.get('/settlement-report', async (req, res) => {
  try {
    const supabase = getSupabase();
    const { fromISO, toISO, label, key } = resolveSettlementRange(req.query);

    // Pull every order in the window (not just one page) so totals are exact.
    const selectCols = 'id, total_amount, food_amount, room_delivery_charge, cod_tax, cod_advance, remaining_to_collect, payment_method, payment_id, status, delivery_type, restaurant_id, assigned_partner_id, created_at, delivered_at';
    const orders = await fetchAllRows((from, to) => {
      let qb = supabase.from('orders').select(selectCols).order('created_at', { ascending: false }).range(from, to);
      if (fromISO) qb = qb.gte('created_at', fromISO);
      if (toISO) qb = qb.lte('created_at', toISO);
      return qb;
    });

    // Reference data for display names.
    const [restRes, partRes] = await Promise.all([
      supabase.from('restaurants').select('id, name'),
      supabase.from('partners').select('id, name, phone'),
    ]);
    const restaurantNames = {};
    (restRes.data || []).forEach(r => { restaurantNames[r.id] = r.name; });
    const partnerInfo = {};
    (partRes.data || []).forEach(p => { partnerInfo[p.id] = { name: p.name, phone: p.phone }; });

    // ── Integer-paise helpers (avoid float drift) ──
    const toPaise = (x) => Math.round((parseFloat(x) || 0) * 100);
    const foodPaise = (o) => Math.round(orderFoodValue(o) * 100); // food value, excl GST & delivery
    // Room COD cash collected at the door = remaining_to_collect, falling back
    // to the food value for older rows where it was not stored.
    const roomCodPaise = (o) => {
      const rem = parseFloat(o.remaining_to_collect);
      return rem > 0 ? Math.round(rem * 100) : foodPaise(o);
    };

    const valid = orders.filter(o => SETTLEMENT_VALID_STATUSES.has(o.status));

    // ── Restaurant-wise settlement (NIVA Foods only) ──────────────────────────
    // Settlement = total food value − Normal COD food value.
    // Room COD stays INCLUDED; only Normal COD is excluded.
    const restAgg = {};
    for (const o of valid) {
      if (!o.restaurant_id) continue; // NIVA Deliveries (no restaurant) are not restaurant settlements
      const r = restAgg[o.restaurant_id] || (restAgg[o.restaurant_id] = {
        restaurantId: o.restaurant_id,
        name: restaurantNames[o.restaurant_id] || 'Unknown Restaurant',
        orderCount: 0, totalPaise: 0, normalCodPaise: 0,
      });
      r.orderCount += 1;
      const fp = foodPaise(o);
      r.totalPaise += fp;
      if (o.delivery_type === 'normal' && o.payment_method === 'cod') {
        r.normalCodPaise += fp; // Normal COD → excluded from settlement
      }
    }
    const restaurants = Object.values(restAgg)
      .map(r => ({
        restaurantId: r.restaurantId,
        name: r.name,
        orderCount: r.orderCount,
        totalOrderValue: Number((r.totalPaise / 100).toFixed(2)),
        normalCodAmount: Number((r.normalCodPaise / 100).toFixed(2)),
        settlement: Number(((r.totalPaise - r.normalCodPaise) / 100).toFixed(2)),
      }))
      .sort((a, b) => b.settlement - a.settlement);

    const restTotalPaise = Object.values(restAgg).reduce((s, r) => s + r.totalPaise, 0);
    const restNormalCodPaise = Object.values(restAgg).reduce((s, r) => s + r.normalCodPaise, 0);
    const restSettlePaise = restTotalPaise - restNormalCodPaise;

    // ── Delivery-partner-wise settlement ──────────────────────────────────────
    // Only partners who actually ACCEPTED ≥1 eligible order (assigned_partner_id).
    const partAgg = {};
    for (const o of valid) {
      if (!o.assigned_partner_id) continue; // only orders a partner actually claimed
      const info = partnerInfo[o.assigned_partner_id] || {};
      const p = partAgg[o.assigned_partner_id] || (partAgg[o.assigned_partner_id] = {
        partnerId: o.assigned_partner_id,
        name: info.name || 'Unknown Partner',
        phone: info.phone || null,
        ordersAccepted: 0, roomCodPaise: 0,
      });
      p.ordersAccepted += 1;
      if (o.delivery_type === 'room' && o.payment_method === 'cod') {
        p.roomCodPaise += roomCodPaise(o);
      }
    }
    const partners = Object.values(partAgg)
      .map(p => ({
        partnerId: p.partnerId,
        name: p.name,
        phone: p.phone,
        ordersAccepted: p.ordersAccepted,
        ratePerOrder: PARTNER_SETTLEMENT_RATE,
        settlement: Number((p.ordersAccepted * PARTNER_SETTLEMENT_RATE).toFixed(2)),
        roomCodTotal: Number((p.roomCodPaise / 100).toFixed(2)),
      }))
      .sort((a, b) => b.settlement - a.settlement);

    const partnerSettlePaise = partners.reduce((s, p) => s + toPaise(p.settlement), 0);
    const partnerRoomCodPaise = Object.values(partAgg).reduce((s, p) => s + p.roomCodPaise, 0);
    const partnerOrdersTotal = partners.reduce((s, p) => s + p.ordersAccepted, 0);

    // ── Total customer paid ───────────────────────────────────────────────────
    //   • Prepaid (non-COD): full online payment (total_amount) for orders with a
    //     captured payment_id. Failed/abandoned payments never create an order row;
    //     cancelled/rejected already excluded above.
    //   • COD: the online advance (total_amount) is captured at order time; the
    //     remaining cash is counted ONLY once the order is delivered (collection
    //     recorded). Uncollected COD is NOT treated as money received.
    // No refund ledger exists in the schema, so refunds cannot be netted here;
    // cancelled orders (the common refund case) are already excluded.
    let customerPaidPaise = 0;
    for (const o of valid) {
      if (o.payment_method === 'cod') {
        customerPaidPaise += toPaise(o.total_amount); // online advance captured
        if (o.status === 'delivered') {
          const rem = parseFloat(o.remaining_to_collect);
          if (rem > 0) customerPaidPaise += Math.round(rem * 100); // cash collected at door
        }
      } else if (o.payment_id) {
        customerPaidPaise += toPaise(o.total_amount); // prepaid captured online
      }
    }

    const totalCustomerPaid = Number((customerPaidPaise / 100).toFixed(2));
    const totalRestaurantSettlements = Number((restSettlePaise / 100).toFixed(2));
    const totalPartnerSettlements = Number((partnerSettlePaise / 100).toFixed(2));
    // Final Amount = Customer Paid − Restaurant Settlements + Partner Settlements
    const finalAmount = Number(((customerPaidPaise - restSettlePaise + partnerSettlePaise) / 100).toFixed(2));

    return res.json({
      success: true,
      data: {
        range: { fromISO, toISO, label, key },
        orderCount: valid.length,
        restaurants,
        restaurantTotals: {
          orderCount: restaurants.reduce((s, r) => s + r.orderCount, 0),
          totalOrderValue: Number((restTotalPaise / 100).toFixed(2)),
          normalCodAmount: Number((restNormalCodPaise / 100).toFixed(2)),
          settlement: totalRestaurantSettlements,
        },
        partners,
        partnerTotals: {
          ordersAccepted: partnerOrdersTotal,
          settlement: totalPartnerSettlements,
          roomCodTotal: Number((partnerRoomCodPaise / 100).toFixed(2)),
        },
        totals: {
          totalCustomerPaid,
          totalRestaurantSettlements,
          totalPartnerSettlements,
          finalAmount,
        },
      },
    });
  } catch (err) {
    console.error('[Analytics] GET /settlement-report error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to build settlement report' });
  }
});

module.exports = router;
