/**
 * Order search helpers — used by the partner order-search endpoint
 * (routes/partnerManagement.js → GET /api/partner/orders/search).
 *
 * These functions are pure and dependency-free so they can be unit-tested
 * directly (see orderSearch.test.js). The route layer is responsible for
 * applying the eligibility/ownership filters; these helpers ONLY build the
 * free-text portion of the query in a way that is safe for PostgREST.
 */

// Columns searched in the DB. Kept in sync with the client-side
// SEARCHABLE_ORDER_FIELDS in mobile/shared/src/utils/orderSearch.ts so that
// local (Available/Active) and server-side (Completed) search behave the same.
const SEARCH_FIELDS = [
  'order_number',   // Order ID (e.g. "MR102")
  'customer_name',
  'customer_phone',
  'hostel_name',
  'room_number',    // delivery location
  'delivery_block', // academic block
  'vendor_name',    // restaurant name (partial, when stored on the order row)
];

// Upper bound on the length of a search term we will act on. Anything longer is
// truncated — a human order search is never longer than this.
const MAX_TERM_LENGTH = 60;

/**
 * Sanitize a raw user search term for safe use inside a PostgREST `.or()`
 * filter string.
 *
 * PostgREST treats these characters as filter syntax: comma, parentheses,
 * dot and colon; `*` and `%` are ilike wildcards. We replace all of them (and
 * backslash / quotes) with spaces so the user can neither break out of the
 * filter nor inject their own wildcards, then collapse whitespace, trim, and
 * cap the length.
 *
 * NOTE: the term is only ever interpolated into an `ilike.*term*` fragment that
 * Supabase sends as a parameterized PostgREST request — it is never spliced
 * into raw SQL. This sanitization is defence-in-depth for the filter grammar.
 *
 * Returns '' when nothing searchable remains. Callers MUST treat '' as
 * "no query" and return an empty result set (never an unfiltered dump).
 *
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeSearchTerm(raw) {
  if (raw == null) return '';
  return String(raw)
    .replace(/[,()*%\\"':.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TERM_LENGTH);
}

/**
 * Build the PostgREST `.or()` filter string that matches `term`
 * (case-insensitive substring) across SEARCH_FIELDS, plus an optional
 * `restaurant_id.in.(...)` clause so restaurant-NAME matches — which the caller
 * resolves to restaurant ids — are included even when an order row's
 * vendor_name column is blank.
 *
 * `term` MUST already be sanitized. Returns null when `term` is empty, so the
 * caller can short-circuit to an empty result rather than issue an unfiltered
 * query.
 *
 * @param {string} term  already-sanitized search term
 * @param {string[]} [restaurantIds]  restaurant ids whose name matched the term
 * @returns {string|null}
 */
function buildOrderSearchOrFilter(term, restaurantIds = []) {
  if (!term) return null;
  const parts = SEARCH_FIELDS.map((field) => `${field}.ilike.*${term}*`);
  const ids = (restaurantIds || []).filter(Boolean);
  if (ids.length > 0) {
    parts.push(`restaurant_id.in.(${ids.join(',')})`);
  }
  return parts.join(',');
}

module.exports = {
  SEARCH_FIELDS,
  MAX_TERM_LENGTH,
  sanitizeSearchTerm,
  buildOrderSearchOrFilter,
};
