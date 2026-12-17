/**
 * Shared, serverless-safe rate limiting for NIVA.
 *
 * Problem: the old in-memory limiter in index.js kept counters in a per-process
 * object. On Vercel each serverless instance has its own memory and cold-starts
 * reset it, so the limit was neither shared nor reliable.
 *
 * This limiter uses a fixed-window counter in **Upstash Redis** (REST API) so
 * ALL instances share the same count. It needs no new npm dependency — it calls
 * the Upstash REST endpoint with the global `fetch` (Node 18+).
 *
 * Degradation policy (never blocks all traffic, never silently disables):
 *   • Upstash configured + reachable → distributed limiting (authoritative).
 *   • Upstash not configured          → per-instance in-memory limiting (still on).
 *   • Upstash transient error         → fall back to in-memory for that request
 *                                       and log once (protection stays on).
 *   • Unexpected limiter error        → fail OPEN for that one request (a bug in
 *                                       the limiter must never take the API down).
 *
 * Config (set both to enable distributed mode):
 *   UPSTASH_REDIS_REST_URL   = https://<db>.upstash.io
 *   UPSTASH_REDIS_REST_TOKEN = <rest token>
 */

const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const upstashEnabled = !!(UPSTASH_URL && UPSTASH_TOKEN);

// ── In-memory fallback store ────────────────────────────────────────────────
const memStore = new Map(); // key -> { count, resetAt }
let lastSweep = Date.now();

function memHit(key, limit, windowMs) {
  const now = Date.now();
  if (now - lastSweep > 60_000) {
    for (const [k, v] of memStore) if (v.resetAt <= now) memStore.delete(k);
    lastSweep = now;
  }
  let e = memStore.get(key);
  if (!e || e.resetAt <= now) {
    e = { count: 0, resetAt: now + windowMs };
    memStore.set(key, e);
  }
  e.count += 1;
  return { count: e.count, limited: e.count > limit };
}

// ── Upstash fixed-window counter ────────────────────────────────────────────
let upstashWarned = false;

async function upstashHit(key, limit, windowSeconds) {
  // Pipeline: INCR then EXPIRE (NX = only set TTL once per window key).
  const resp = await fetch(`${UPSTASH_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([
      ['INCR', key],
      ['EXPIRE', key, String(windowSeconds), 'NX'],
    ]),
    // Keep the limiter fast; a slow Redis must not stall the request.
    signal: AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined,
  });
  if (!resp.ok) throw new Error(`Upstash HTTP ${resp.status}`);
  const data = await resp.json();
  const count = Number(Array.isArray(data) ? data[0]?.result : data?.result);
  if (!Number.isFinite(count)) throw new Error('Upstash malformed response');
  return { count, limited: count > limit };
}

function clientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.ip || req.connection?.remoteAddress || 'unknown';
}

/**
 * Create an Express rate-limit middleware.
 * @param {object} opts
 * @param {string} opts.bucket   logical name (keeps buckets independent)
 * @param {number} opts.limit    max requests per window
 * @param {number} opts.windowMs window length in ms (default 60s)
 * @param {(req)=>string} [opts.keyBy] custom key (default: client IP)
 */
function createRateLimiter({ bucket = 'global', limit = 300, windowMs = 60_000, keyBy } = {}) {
  const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));
  return async function rateLimiter(req, res, next) {
    try {
      const id = keyBy ? keyBy(req) : clientIp(req);
      const windowId = Math.floor(Date.now() / windowMs);
      const key = `rl:${bucket}:${id}:${windowId}`;

      let limited = false;
      if (upstashEnabled) {
        try {
          ({ limited } = await upstashHit(key, limit, windowSeconds));
        } catch (e) {
          if (!upstashWarned) {
            upstashWarned = true;
            console.warn('[rateLimit] Upstash unavailable — degrading to in-memory:', e.message);
          }
          ({ limited } = memHit(key, limit, windowMs));
        }
      } else {
        ({ limited } = memHit(key, limit, windowMs));
      }

      if (limited) {
        res.setHeader('Retry-After', String(windowSeconds));
        return res.status(429).json({
          success: false,
          error: 'Too many requests. Please try again later.',
        });
      }
      return next();
    } catch (e) {
      // A limiter bug must never take the whole API down — fail open for this request.
      console.error('[rateLimit] unexpected error (failing open for this request):', e.message);
      return next();
    }
  };
}

module.exports = { createRateLimiter, upstashEnabled };
