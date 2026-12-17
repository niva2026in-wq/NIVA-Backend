/**
 * verify-jwt-secret.js — confirm SUPABASE_JWT_SECRET is correct BEFORE deploying.
 *
 * The backend verifies Supabase access tokens with HS256 using the project's
 * legacy JWT secret (Supabase Dashboard → Project Settings → API → "JWT Secret").
 * If that secret is wrong/missing, every authenticated request is rejected — so
 * verify it here against a REAL access token first.
 *
 * How to get a real access token:
 *   • Log in on the website/app, then in the browser console:
 *       (await supabase.auth.getSession()).data.session.access_token
 *   • Or copy the Authorization: Bearer <token> from a network request.
 *
 * Usage (PowerShell):
 *   $env:SUPABASE_JWT_SECRET="<secret>"; node scripts/verify-jwt-secret.js "<access_token>"
 * Or:
 *   node scripts/verify-jwt-secret.js "<access_token>" "<secret>"
 *
 * Exit code 0 = token verified with the secret (safe to deploy that secret).
 * Exit code 1 = verification failed (DO NOT deploy — fix the secret first).
 */
const jwt = require('jsonwebtoken');
require('dotenv').config();

function b64urlJson(seg) {
  try {
    return JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

const token = process.argv[2];
const secret = process.argv[3] || process.env.SUPABASE_JWT_SECRET;

if (!token) {
  console.error('ERROR: pass a real Supabase access token as the first argument.');
  console.error('Usage: node scripts/verify-jwt-secret.js "<access_token>" [secret]');
  process.exit(1);
}

const parts = token.split('.');
if (parts.length !== 3) {
  console.error('ERROR: that does not look like a JWT (expected 3 dot-separated segments).');
  process.exit(1);
}

const header = b64urlJson(parts[0]) || {};
const payload = b64urlJson(parts[1]) || {};

console.log('Token header :', JSON.stringify(header));
console.log('Algorithm    :', header.alg);
console.log('Subject (sub):', payload.sub);
console.log('Role claim   :', payload.app_metadata?.role ?? payload.role ?? '(none)');
console.log('Expires      :', payload.exp ? new Date(payload.exp * 1000).toISOString() : '(none)');

if (header.alg && header.alg !== 'HS256') {
  console.warn(
    `\nNOTE: alg is ${header.alg} (asymmetric signing keys), not HS256. The backend ` +
    `currently verifies HS256 with the legacy JWT secret. Either keep the legacy ` +
    `shared secret enabled in Supabase, or switch verification to JWKS. Ask before ` +
    `deploying in this case.`
  );
}

if (!secret) {
  console.error('\nERROR: no secret provided. Set SUPABASE_JWT_SECRET or pass it as arg 2.');
  process.exit(1);
}

try {
  const verified = jwt.verify(token, secret, { algorithms: ['HS256'] });
  console.log('\n✅ SIGNATURE VALID — this secret verifies this token.');
  console.log('   Legit users WILL authenticate with this SUPABASE_JWT_SECRET.');
  console.log('   Set it in Vercel → Project → Settings → Environment Variables.');
  process.exit(0);
} catch (e) {
  console.error('\n❌ SIGNATURE INVALID:', e.message);
  console.error('   This secret would REJECT real users. Do NOT deploy it.');
  console.error('   Copy the exact "JWT Secret" from Supabase → Settings → API.');
  process.exit(1);
}
