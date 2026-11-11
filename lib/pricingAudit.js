/**
 * pricingAudit.js — append-only writer for the pricing_audit_log table.
 *
 * Every successful pricing/config change goes through here so the admin "Price
 * Change History" page can always answer: who changed what, from what to what,
 * when, and why. Writes are best-effort and NEVER throw into the calling
 * request — an audit failure must not roll back a legitimate pricing change,
 * but it is logged loudly so it can be investigated.
 */
const { getSupabase } = require('./supabase');

/**
 * @param {object} supabase service-role client (optional; falls back to getSupabase)
 * @param {object} entry
 * @param {string} [entry.adminId]
 * @param {string} [entry.adminEmail]
 * @param {string} [entry.collegeId]
 * @param {string} [entry.restaurantId]
 * @param {string}  entry.entity     'block' | 'menu_bulk' | 'gst' | 'handling' | 'platform_fee' | 'charge_config'
 * @param {string} [entry.field]
 * @param {*}       [entry.previousValue]
 * @param {*}       [entry.newValue]
 * @param {string} [entry.operation] 'create'|'update'|'delete'|'enable'|'disable'|'apply'|'reset'
 * @param {string} [entry.reason]
 */
async function logPricingChange(supabase, entry = {}) {
  const client = supabase || getSupabase();
  try {
    await client.from('pricing_audit_log').insert([{
      admin_id: entry.adminId || null,
      admin_email: entry.adminEmail || null,
      college_id: entry.collegeId || null,
      restaurant_id: entry.restaurantId || null,
      entity: entry.entity,
      field: entry.field || null,
      previous_value: entry.previousValue != null ? String(entry.previousValue) : null,
      new_value: entry.newValue != null ? String(entry.newValue) : null,
      operation: entry.operation || null,
      reason: entry.reason || null,
    }]);
  } catch (e) {
    console.error('[PRICING-AUDIT] write failed (non-fatal):', e.message);
  }
}

/**
 * Convenience: log several field-level changes from a before/after diff.
 * Only fields whose value actually changed are recorded.
 */
async function logConfigDiff(supabase, base, before, after, fields) {
  const changes = [];
  for (const f of fields) {
    const prev = before ? before[f] : undefined;
    const next = after ? after[f] : undefined;
    if (String(prev) !== String(next)) {
      changes.push(logPricingChange(supabase, {
        ...base,
        entity: 'charge_config',
        field: f,
        previousValue: prev,
        newValue: next,
        operation: 'update',
      }));
    }
  }
  await Promise.all(changes);
  return changes.length;
}

module.exports = { logPricingChange, logConfigDiff };
