/**
 * corsOrigins.js — single source of truth for CORS allowed origins.
 *
 * Imported by index.js (runtime) and tests/cors.test.js (test-time) so the
 * list is never duplicated and tests always cover the production value.
 *
 * Rules:
 *   • Never use a wildcard origin together with credentials:true.
 *   • Add new frontend hostnames here; do NOT remove existing ones without
 *     confirming the mobile apps and partner/restaurant portals no longer use them.
 *   • Vercel preview deployments (*.vercel.app) are allowed via regex so
 *     preview URLs work automatically without editing this list.
 */

const allowedOrigins = [
  // Local development
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  // Vercel production deployment (original)
  'https://niva-frontend.vercel.app',
  // Legacy production domain
  'https://niva2026.in',
  'https://www.niva2026.in',
  // Current production domain (migrated Dec 2026)
  'https://nivaa.site',
  'https://www.nivaa.site',
];

/**
 * Returns true when the origin should be allowed.
 *
 *   • Undefined / null origin → mobile apps, curl, server-to-server → allowed.
 *   • Listed origin → allowed.
 *   • *.vercel.app → Vercel preview deployments → allowed.
 *   • Anything else → blocked.
 *
 * This function is the only place that encodes allow/deny logic so the CORS
 * middleware and the error-handler can share it without duplication.
 *
 * @param {string|undefined} origin - Value of the request Origin header.
 * @returns {boolean}
 */
function isOriginAllowed(origin) {
  if (!origin) return true; // no Origin header → not a browser cross-origin request
  if (allowedOrigins.includes(origin)) return true;
  if (/\.vercel\.app$/.test(origin)) return true;
  return false;
}

module.exports = { allowedOrigins, isOriginAllowed };
