/**
 * collegeMenu.js — college-specific menu price & availability resolution.
 *
 * ONE shared menu (menu_items) + optional per-college overrides
 * (menu_item_college_overrides). The "effective" price/availability a customer
 * at a given college sees is:
 *   price        = override.price        ?? menu_items.price
 *   in_stock     = override.is_available ?? menu_items.in_stock
 *
 * This is the single source of truth used by:
 *   • the customer effective-menu endpoint,
 *   • the restaurant menu-management (per-college) endpoints,
 *   • order creation (server-authoritative price + availability per college).
 *
 * Everything uses the service-role client passed in by the caller.
 */

/**
 * True when an error means the overrides table doesn't exist yet (migration 031
 * not run). We degrade gracefully to "no overrides" so existing menu reads and
 * — critically — checkout keep working until the migration is applied.
 */
function isMissingOverrideTable(error) {
  if (!error) return false;
  const code = error.code || '';
  const msg = (error.message || '').toLowerCase();
  return code === 'PGRST205' || code === '42P01' ||
    msg.includes('could not find the table') || msg.includes('does not exist');
}

/** Load overrides for a set of menu items at one college → Map<item_id, row>. */
async function getOverridesMap(supabase, menuItemIds, collegeId) {
  const map = new Map();
  const ids = Array.from(new Set((menuItemIds || []).filter(Boolean)));
  if (ids.length === 0 || !collegeId) return map;
  const { data, error } = await supabase
    .from('menu_item_college_overrides')
    .select('menu_item_id, price, is_available')
    .eq('college_id', collegeId)
    .in('menu_item_id', ids);
  if (error) {
    if (isMissingOverrideTable(error)) return map; // migration 031 not run yet → no overrides
    throw error;
  }
  (data || []).forEach((r) => map.set(r.menu_item_id, r));
  return map;
}

/** Effective price for a base item under an optional override. */
function effectivePrice(basePrice, override) {
  if (override && override.price != null) return Number(override.price);
  return Number(basePrice) || 0;
}

/** Effective availability — override wins, else base in_stock (default true). */
function effectiveAvailable(baseInStock, override) {
  if (override && override.is_available != null) return override.is_available === true;
  return baseInStock !== false;
}

/**
 * Full effective menu for a restaurant at a college. Returns menu_items rows
 * with `price` and `in_stock` already resolved for that college, plus flags so
 * the restaurant UI can tell an override apart from an inherited default.
 */
async function getEffectiveMenu(supabase, restaurantId, collegeId) {
  const { data: items, error } = await supabase
    .from('menu_items')
    .select('id, name, description, category, image_url, is_veg, in_stock, is_active, price, original_price, restaurant_id')
    .eq('restaurant_id', restaurantId)
    .order('category', { ascending: true })
    .order('name', { ascending: true });
  if (error) throw error;

  const overrides = collegeId
    ? await getOverridesMap(supabase, (items || []).map((i) => i.id), collegeId)
    : new Map();

  return (items || []).map((it) => {
    const ov = overrides.get(it.id);
    return {
      ...it,
      // Base values preserved for the owner UI:
      base_price: it.price,
      base_in_stock: it.in_stock,
      // Effective (college-specific) values the customer would see:
      price: effectivePrice(it.price, ov),
      in_stock: effectiveAvailable(it.in_stock, ov),
      has_override: !!ov,
      override_price: ov && ov.price != null ? Number(ov.price) : null,
      override_available: ov && ov.is_available != null ? ov.is_available : null,
      college_id: collegeId || null,
    };
  });
}

/**
 * Apply college pricing + availability to server-verified cart items.
 * `verifiedItems` already carry the BASE server price; this replaces each with
 * the college-effective price and recomputes totals, and returns the list of
 * item names that are UNAVAILABLE for that college.
 *
 * When collegeId is null (e.g. NIVA Deliveries), items pass through unchanged.
 *
 * @returns {{ items: Array, total: number, unavailable: string[] }}
 */
async function applyCollegePricing(supabase, verifiedItems, collegeId) {
  const items = Array.isArray(verifiedItems) ? verifiedItems.map((i) => ({ ...i })) : [];
  if (!collegeId || items.length === 0) {
    const total = items.reduce((s, it) => s + (Number(it.price) || 0) * (parseInt(it.quantity, 10) || 0), 0);
    return { items, total, unavailable: [] };
  }

  const ids = items.map((i) => i.id).filter(Boolean);
  // Base in_stock for each item (availability default when no override).
  const { data: baseRows, error: baseErr } = await supabase
    .from('menu_items')
    .select('id, in_stock')
    .in('id', ids);
  if (baseErr) throw baseErr;
  const baseStock = new Map((baseRows || []).map((r) => [r.id, r.in_stock]));

  const overrides = await getOverridesMap(supabase, ids, collegeId);

  let total = 0;
  const unavailable = [];
  for (const it of items) {
    const ov = overrides.get(it.id);
    const price = effectivePrice(it.price, ov);
    const qty = parseInt(it.quantity, 10) || 0;
    it.price = price;
    it.total = price * qty;
    total += it.total;
    const available = effectiveAvailable(baseStock.has(it.id) ? baseStock.get(it.id) : true, ov);
    if (!available) unavailable.push(it.name || it.id);
  }
  return { items, total, unavailable };
}

/**
 * Upsert a single-field override (price or availability) for one item+college.
 * Never clobbers the OTHER field — a partial upsert preserves the existing row.
 */
async function setOverride(supabase, { menuItemId, restaurantId, collegeId, price, isAvailable, updatedBy }) {
  const { data: existing } = await supabase
    .from('menu_item_college_overrides')
    .select('id, price, is_available')
    .eq('menu_item_id', menuItemId)
    .eq('college_id', collegeId)
    .maybeSingle();

  const row = {
    menu_item_id: menuItemId,
    restaurant_id: restaurantId,
    college_id: collegeId,
    price: price !== undefined ? price : (existing ? existing.price : null),
    is_available: isAvailable !== undefined ? isAvailable : (existing ? existing.is_available : null),
    updated_at: new Date().toISOString(),
    updated_by: updatedBy || null,
  };

  if (existing) {
    const { data, error } = await supabase
      .from('menu_item_college_overrides')
      .update(row).eq('id', existing.id)
      .select('menu_item_id, college_id, price, is_available').single();
    if (error) throw error;
    return data;
  }
  const { data, error } = await supabase
    .from('menu_item_college_overrides')
    .insert([row])
    .select('menu_item_id, college_id, price, is_available').single();
  if (error) throw error;
  return data;
}

module.exports = {
  getOverridesMap,
  getEffectiveMenu,
  applyCollegePricing,
  setOverride,
  effectivePrice,
  effectiveAvailable,
};
