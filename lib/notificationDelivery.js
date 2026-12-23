/**
 * Notification delivery helpers (pure) — NIVA Backend
 *
 * Extracted from customerPushService.js so the two correctness-critical pieces
 * of the push pipeline can be unit-tested without a live FCM endpoint:
 *
 *   1. classifyFcmSend  — turn an FCM HTTP v1 error into a safe action:
 *      deactivate the token ONLY when Firebase confirms it is unregistered,
 *      retry transient failures, and never kill a valid token because of a
 *      payload, quota, auth or config problem.
 *   2. dedupeTokenRows  — collapse duplicate tokens and count distinct
 *      customers-with-devices vs total devices.
 *   3. summarizeResults — aggregate per-token outcomes into the stats the admin
 *      dashboard reports (success / failure / invalid-removed / retryable).
 *
 * See the "81 devices / 1 attempted / 0 successful" investigation: the old code
 * deactivated tokens on INVALID_ARGUMENT and conflated every failure, so a
 * single misconfiguration or transient error could silently prune live tokens.
 */

// FCM v1 statuses / FcmError codes that mean the token is permanently gone.
const UNREGISTERED = new Set(['UNREGISTERED', 'NOT_FOUND']);

// Transient conditions — safe to retry, must NOT deactivate.
const RETRYABLE_STATUS = new Set(['UNAVAILABLE', 'INTERNAL', 'QUOTA_EXCEEDED', 'RESOURCE_EXHAUSTED']);
const RETRYABLE_CODE = new Set(['MESSAGE_RATE_EXCEEDED', 'QUOTA_EXCEEDED', 'UNAVAILABLE', 'INTERNAL']);

// Credential / project configuration problems — retrying won't help and the
// token is NOT invalid; surface as an auth failure so an admin can fix config.
const AUTH_STATUS = new Set(['UNAUTHENTICATED', 'PERMISSION_DENIED']);
const AUTH_CODE = new Set(['THIRD_PARTY_AUTH_ERROR', 'SENDER_ID_MISMATCH', 'APNS_AUTH_ERROR']);

/**
 * Classify the outcome of a single FCM send.
 *
 * @param {object} p
 * @param {number} [p.httpStatus] — HTTP status of the FCM response (200 = ok)
 * @param {string} [p.status]     — error.status (e.g. 'UNREGISTERED', 'INVALID_ARGUMENT')
 * @param {string} [p.errorCode]  — messaging FcmError code from error.details[]
 * @param {boolean}[p.networkError] — true when the request never completed (fetch threw)
 * @returns {{ success:boolean, deactivate:boolean, retryable:boolean, category:string }}
 */
function classifyFcmSend({ httpStatus, status, errorCode, networkError } = {}) {
  if (networkError) {
    // Never completed — transient by definition. Retry, never deactivate.
    return { success: false, deactivate: false, retryable: true, category: 'network' };
  }
  if (httpStatus && httpStatus >= 200 && httpStatus < 300) {
    return { success: true, deactivate: false, retryable: false, category: 'ok' };
  }

  const s = (status || '').toUpperCase();
  const c = (errorCode || '').toUpperCase();

  // Confirmed unregistered → the ONLY case where we deactivate a token.
  if (UNREGISTERED.has(s) || UNREGISTERED.has(c)) {
    return { success: false, deactivate: true, retryable: false, category: 'unregistered' };
  }

  // Auth / credential / sender mismatch — config problem, token still valid.
  if (AUTH_STATUS.has(s) || AUTH_CODE.has(c)) {
    return { success: false, deactivate: false, retryable: false, category: 'auth' };
  }

  // Transient — retry, keep the token.
  if (RETRYABLE_STATUS.has(s) || RETRYABLE_CODE.has(c)) {
    return { success: false, deactivate: false, retryable: true, category: 'retryable' };
  }
  if (httpStatus === 429 || (httpStatus && httpStatus >= 500)) {
    return { success: false, deactivate: false, retryable: true, category: 'retryable' };
  }

  // INVALID_ARGUMENT can be a malformed payload OR a malformed token — ambiguous,
  // so we fail the send but do NOT deactivate (never kill a possibly-valid token).
  if (s === 'INVALID_ARGUMENT' || c === 'INVALID_ARGUMENT') {
    return { success: false, deactivate: false, retryable: false, category: 'invalid_argument' };
  }

  // Anything else: fail safe — count as failure, keep the token.
  return { success: false, deactivate: false, retryable: false, category: 'unknown' };
}

/**
 * Collapse duplicate push tokens and compute coverage counts.
 * @param {Array<{customer_id:string, push_token:string}>} rows
 * @returns {{ tokens:string[], deviceCount:number, customersWithDevices:number,
 *             rows:Array<{customer_id:string, push_token:string}> }}
 */
function dedupeTokenRows(rows) {
  const seen = new Set();
  const deduped = [];
  for (const r of rows || []) {
    if (!r || !r.push_token || seen.has(r.push_token)) continue;
    seen.add(r.push_token);
    deduped.push(r);
  }
  const customersWithDevices = new Set(deduped.map(r => r.customer_id)).size;
  return {
    rows: deduped,
    tokens: deduped.map(r => r.push_token),
    deviceCount: deduped.length,
    customersWithDevices,
  };
}

/**
 * Aggregate per-token send outcomes into dashboard statistics.
 * @param {Array<{ success:boolean, deactivate:boolean, retryable:boolean }>} results
 * @returns {{ successCount:number, failureCount:number, invalidRemoved:number,
 *             retryableFailures:number, authFailures:number }}
 */
function summarizeResults(results) {
  let successCount = 0, failureCount = 0, invalidRemoved = 0, retryableFailures = 0, authFailures = 0;
  for (const r of results || []) {
    if (r && r.success) { successCount++; continue; }
    failureCount++;
    if (r && r.deactivate) invalidRemoved++;
    if (r && r.retryable) retryableFailures++;
    if (r && r.category === 'auth') authFailures++;
  }
  return { successCount, failureCount, invalidRemoved, retryableFailures, authFailures };
}

module.exports = { classifyFcmSend, dedupeTokenRows, summarizeResults };
