/**
 * Phone-number helpers for customer identity.
 *
 * Extracted from index.js so the duplicate-phone decision logic — the guard
 * behind the "This phone number is already registered to another account"
 * error — can be unit-tested in isolation (see phone.test.js). The database
 * fetch stays in index.js; everything here is pure.
 */

/**
 * Canonicalise a mobile number to its bare 10-digit Indian form so phone
 * comparisons are never defeated by formatting (+91, leading 0, spaces, dashes).
 * customers.phone has historically been stored in several shapes, which is a
 * root cause of false "already registered" matches.
 *
 * @param {unknown} phone
 * @returns {string} last 10 digits, the stripped digits if a legacy value is
 *   shorter (so comparisons still line up), or '' when nothing can be extracted.
 */
function normalizePhone(phone) {
  if (phone === undefined || phone === null) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/**
 * Build the distinct set of stored representations a number may match, so the
 * DB pre-filter catches +91/0-prefixed and raw rows. Final correctness still
 * relies on normalizePhone comparison in pickPhoneConflict.
 *
 * @param {unknown} phone
 * @returns {string[]}
 */
function phoneQueryVariants(phone) {
  const target = normalizePhone(phone);
  if (!target) return [];
  const raw = String(phone).trim();
  return Array.from(new Set(
    [target, `+91${target}`, `91${target}`, `0${target}`, raw].filter(Boolean)
  ));
}

/**
 * Decide whether any of the already-fetched candidate rows represents a
 * GENUINELY DIFFERENT account that owns `phone`.
 *
 * Rules (all three fix the reported lockout):
 *   • Normalise both sides — formatting never causes a false match or miss.
 *   • Skip the caller's own row (selfId).
 *   • Skip any row owned by the SAME verified person (same email, proven by the
 *     JWT) — a single human can accumulate multiple customers rows (new OAuth
 *     uid, legacy email row, pre-migration row) and must not be blocked from
 *     setting their own number.
 *
 * No row is merged, unlinked or deleted here — this only reports a conflict.
 *
 * @param {Array<{id:string,email:string|null,phone:unknown}>} rows
 * @param {{ phone?: unknown, target?: string, selfId?: string, selfEmail?: string|null }} opts
 * @returns {{id:string,email:string|null}|null}
 */
function pickPhoneConflict(rows, opts = {}) {
  const target = opts.target != null ? opts.target : normalizePhone(opts.phone);
  if (!target || !Array.isArray(rows)) return null;
  const selfEmailLc = (opts.selfEmail || '').trim().toLowerCase();
  for (const row of rows) {
    if (!row) continue;
    if (row.id === opts.selfId) continue;
    if (normalizePhone(row.phone) !== target) continue;
    const ownerEmailLc = (row.email || '').trim().toLowerCase();
    if (selfEmailLc && ownerEmailLc && ownerEmailLc === selfEmailLc) continue;
    return { id: row.id, email: row.email == null ? null : row.email };
  }
  return null;
}

module.exports = { normalizePhone, phoneQueryVariants, pickPhoneConflict };
