/**
 * Auth middleware — JWT verification + role-source security tests.
 *
 * Proves the Phase-2 security fixes actually hold:
 *   1. A validly-signed token is accepted (legit users authenticate).
 *   2. A token signed with the WRONG secret is rejected (forged tokens fail).
 *   3. A tampered payload is rejected.
 *   4. An expired token is rejected.
 *   5. When the secret is missing AND running on Vercel → fail closed.
 *   6. Authorization role comes from app_metadata ONLY (user_metadata is
 *      user-writable and must never grant privileges).
 *
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import jwt from 'jsonwebtoken';

const SECRET = 'test-jwt-secret-abc123';
const WRONG = 'some-other-secret';

// Snapshot env we mutate so nothing leaks into other test files sharing the worker.
const ORIG = {
  SUPABASE_JWT_SECRET: process.env.SUPABASE_JWT_SECRET,
  VERCEL: process.env.VERCEL,
};
function restoreEnv() {
  for (const k of ['SUPABASE_JWT_SECRET', 'VERCEL']) {
    if (ORIG[k] === undefined) delete process.env[k];
    else process.env[k] = ORIG[k];
  }
}
afterEach(restoreEnv);
afterAll(restoreEnv);

async function loadAuth() {
  // Fresh module each time so it re-reads process.env (secret / VERCEL).
  vi.resetModules();
  const mod = await import('./auth.js');
  return mod.default ?? mod;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

function sign(payload, secret = SECRET) {
  return jwt.sign(payload, secret, { algorithm: 'HS256' });
}

const basePayload = (over = {}) => ({
  sub: '11111111-1111-1111-1111-111111111111',
  email: 'user@example.com',
  exp: Math.floor(Date.now() / 1000) + 3600,
  ...over,
});

describe('decodeSupabaseJwt — signature verification', () => {
  beforeEach(() => { process.env.SUPABASE_JWT_SECRET = SECRET; delete process.env.VERCEL; });
  afterEach(() => { delete process.env.SUPABASE_JWT_SECRET; });

  it('accepts a validly-signed token', async () => {
    const { decodeSupabaseJwt } = await loadAuth();
    const { user, error } = decodeSupabaseJwt(sign(basePayload()));
    expect(error).toBeNull();
    expect(user.id).toBe('11111111-1111-1111-1111-111111111111');
  });

  it('rejects a token signed with the wrong secret (forged)', async () => {
    const { decodeSupabaseJwt } = await loadAuth();
    const { user, error } = decodeSupabaseJwt(sign(basePayload(), WRONG));
    expect(user).toBeNull();
    expect(error).toBeTruthy();
  });

  it('rejects a tampered payload', async () => {
    const { decodeSupabaseJwt } = await loadAuth();
    const good = sign(basePayload());
    const [h, , s] = good.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify(basePayload({ app_metadata: { role: 'admin' } }))
    ).toString('base64url');
    const { user, error } = decodeSupabaseJwt(`${h}.${forgedPayload}.${s}`);
    expect(user).toBeNull();
    expect(error).toBeTruthy();
  });

  it('rejects an expired token', async () => {
    const { decodeSupabaseJwt } = await loadAuth();
    const { user, error } = decodeSupabaseJwt(sign(basePayload({ exp: Math.floor(Date.now() / 1000) - 10 })));
    expect(user).toBeNull();
    expect(error).toBeTruthy();
  });
});

describe('decodeSupabaseJwt — fail-closed when secret missing on Vercel', () => {
  afterEach(() => { delete process.env.VERCEL; delete process.env.SUPABASE_JWT_SECRET; });

  it('rejects a well-formed token when no secret is set AND on Vercel', async () => {
    delete process.env.SUPABASE_JWT_SECRET;
    process.env.VERCEL = '1';
    const { decodeSupabaseJwt } = await loadAuth();
    const { user, error } = decodeSupabaseJwt(sign(basePayload()));
    expect(user).toBeNull();
    expect(error).toBeTruthy();
  });
});

describe('authenticateToken + requireRole — role from app_metadata only', () => {
  beforeEach(() => { process.env.SUPABASE_JWT_SECRET = SECRET; delete process.env.VERCEL; });
  afterEach(() => { delete process.env.SUPABASE_JWT_SECRET; });

  it('does NOT treat user_metadata.role=admin as admin (escalation blocked)', async () => {
    const { authenticateToken, requireRole } = await loadAuth();
    const req = { headers: { authorization: `Bearer ${sign(basePayload({ user_metadata: { role: 'admin' }, app_metadata: {} }))}` } };
    const res = makeRes();
    authenticateToken(req, res, () => {});
    expect(req.userRole).toBeFalsy(); // user_metadata ignored for authorization

    const res2 = makeRes();
    let allowed = false;
    requireRole('admin')(req, res2, () => { allowed = true; });
    expect(allowed).toBe(false);
    expect(res2.statusCode).toBe(403);
  });

  it('treats app_metadata.role=admin as admin', async () => {
    const { authenticateToken, requireRole } = await loadAuth();
    const req = { headers: { authorization: `Bearer ${sign(basePayload({ app_metadata: { role: 'admin' } }))}` } };
    const res = makeRes();
    authenticateToken(req, res, () => {});
    expect(req.userRole).toBe('admin');

    const res2 = makeRes();
    let allowed = false;
    requireRole('admin')(req, res2, () => { allowed = true; });
    expect(allowed).toBe(true);
  });

  it('rejects a request with no Authorization header', async () => {
    const { authenticateToken } = await loadAuth();
    const req = { headers: {} };
    const res = makeRes();
    let passed = false;
    authenticateToken(req, res, () => { passed = true; });
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(401);
  });
});
