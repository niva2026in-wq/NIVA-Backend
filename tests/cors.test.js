/**
 * CORS origin configuration tests.
 *
 * Verifies that lib/corsOrigins.js — the single source of truth imported by
 * both the Express middleware and this test — correctly allows the three
 * required production origins, Vercel preview URLs, no-origin requests (mobile
 * apps), and blocks everything else.
 *
 * Tests correspond to the CORS requirements documented in the production
 * migration notes (Dec 2026 Vercel redeployment to nivaa.site).
 */
import { describe, it, expect } from 'vitest';
import { allowedOrigins, isOriginAllowed } from '../lib/corsOrigins.js';

// ── 1. Required production origins ───────────────────────────────────────────
const REQUIRED_ORIGINS = [
  'https://nivaa.site',
  'https://www.nivaa.site',
  'https://niva-frontend.vercel.app',
];

describe('isOriginAllowed — required production origins', () => {
  it.each(REQUIRED_ORIGINS)('allows %s', (origin) => {
    expect(isOriginAllowed(origin)).toBe(true);
  });
});

// ── 2. Legacy / local origins must still be allowed ──────────────────────────
const LEGACY_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'https://niva2026.in',
  'https://www.niva2026.in',
];

describe('isOriginAllowed — preserved legacy / local origins', () => {
  it.each(LEGACY_ORIGINS)('still allows %s', (origin) => {
    expect(isOriginAllowed(origin)).toBe(true);
  });
});

// ── 3. Vercel preview deployments (regex) ────────────────────────────────────
describe('isOriginAllowed — Vercel preview deployments', () => {
  it('allows a typical Vercel preview URL', () => {
    expect(isOriginAllowed('https://niva-frontend-git-fix-123.vercel.app')).toBe(true);
  });

  it('allows any *.vercel.app subdomain', () => {
    expect(isOriginAllowed('https://arbitrary-preview.vercel.app')).toBe(true);
  });

  it('does NOT allow vercel.app itself (no subdomain)', () => {
    // The regex is /\.vercel\.app$/ which requires a dot before vercel.app.
    // A bare https://vercel.app does not match, so it falls through to the
    // explicit list (not present) → blocked.
    expect(isOriginAllowed('https://vercel.app')).toBe(false);
  });
});

// ── 4. No-origin requests (mobile apps, curl, server-to-server) ──────────────
describe('isOriginAllowed — no-origin requests', () => {
  it('allows undefined origin', () => {
    expect(isOriginAllowed(undefined)).toBe(true);
  });

  it('allows null origin', () => {
    expect(isOriginAllowed(null)).toBe(true);
  });

  it('allows empty string origin (should not happen in practice, but safe)', () => {
    // Empty string is falsy → treated the same as no origin.
    expect(isOriginAllowed('')).toBe(true);
  });
});

// ── 5. Unauthorized origins are blocked ──────────────────────────────────────
const BLOCKED_ORIGINS = [
  'https://evil.com',
  'https://niva.fake.site',
  'https://phishing-nivaa.site',          // typosquat attempt
  'https://notnivaa.site',
  'http://nivaa.site',                     // HTTP (not HTTPS) variant
  'https://nivaa.site.evil.com',           // subdomain injection attempt
];

describe('isOriginAllowed — unauthorized origins are blocked', () => {
  it.each(BLOCKED_ORIGINS)('blocks %s', (origin) => {
    expect(isOriginAllowed(origin)).toBe(false);
  });
});

// ── 6. allowedOrigins array completeness ─────────────────────────────────────
describe('allowedOrigins array', () => {
  it('contains all three required production origins', () => {
    for (const origin of REQUIRED_ORIGINS) {
      expect(allowedOrigins).toContain(origin);
    }
  });

  it('does not contain wildcard entries', () => {
    for (const origin of allowedOrigins) {
      expect(origin).not.toContain('*');
    }
  });
});

// ── 7. Simulated CORS middleware behaviour (OPTIONS preflight + GET) ──────────
// Mirrors what the Express cors() middleware does for the three production origins.
describe('Simulated CORS middleware — OPTIONS preflight', () => {
  function simulatePreflight(origin) {
    // Replicates corsOptions.origin callback behaviour
    return new Promise((resolve, reject) => {
      const callback = (err, allowed) => {
        if (err) reject(err);
        else resolve(allowed);
      };
      if (isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    });
  }

  it.each(REQUIRED_ORIGINS)('preflight passes for %s', async (origin) => {
    await expect(simulatePreflight(origin)).resolves.toBe(true);
  });

  it('preflight passes for Vercel preview URL', async () => {
    await expect(simulatePreflight('https://niva-deploy-123.vercel.app')).resolves.toBe(true);
  });

  it('preflight rejects unauthorized origin', async () => {
    await expect(simulatePreflight('https://evil.com')).rejects.toThrow('Not allowed by CORS');
  });
});
