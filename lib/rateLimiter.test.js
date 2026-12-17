/**
 * rateLimiter — in-memory fallback behaviour (Upstash not configured in tests).
 *
 * Verifies the middleware allows up to `limit` requests per window and returns
 * 429 once exceeded, and that separate buckets/IPs are independent.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

async function loadLimiter() {
  vi.resetModules();
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const mod = await import('./rateLimiter.js');
  return mod.default ?? mod;
}

function makeReqRes(ip) {
  const req = { headers: { 'x-forwarded-for': ip }, ip };
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  return { req, res };
}

async function hit(mw, ip) {
  const { req, res } = makeReqRes(ip);
  let passed = false;
  await mw(req, res, () => { passed = true; });
  return { passed, status: res.statusCode };
}

describe('createRateLimiter (in-memory fallback)', () => {
  beforeEach(() => { vi.resetModules(); });

  it('allows up to the limit then returns 429', async () => {
    const { createRateLimiter } = await loadLimiter();
    const mw = createRateLimiter({ bucket: 'test-a', limit: 3, windowMs: 60_000 });

    expect((await hit(mw, '1.1.1.1')).passed).toBe(true);  // 1
    expect((await hit(mw, '1.1.1.1')).passed).toBe(true);  // 2
    expect((await hit(mw, '1.1.1.1')).passed).toBe(true);  // 3
    const fourth = await hit(mw, '1.1.1.1');               // 4 → blocked
    expect(fourth.passed).toBe(false);
    expect(fourth.status).toBe(429);
  });

  it('tracks different IPs independently', async () => {
    const { createRateLimiter } = await loadLimiter();
    const mw = createRateLimiter({ bucket: 'test-b', limit: 1, windowMs: 60_000 });

    expect((await hit(mw, '2.2.2.2')).passed).toBe(true);
    expect((await hit(mw, '2.2.2.2')).status).toBe(429);
    // Different IP is unaffected
    expect((await hit(mw, '3.3.3.3')).passed).toBe(true);
  });
});
