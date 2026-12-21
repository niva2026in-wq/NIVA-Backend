# NIVA Backend — Environment Variables Reference

This document lists every environment variable read by the NIVA Express backend.
Set all variables marked **Required** before starting the container.
Variables marked **Secret** must never be committed to source control or baked into a Docker image.

---

## Server

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `PORT` | Optional | No | HTTP port the Express server listens on. Defaults to `5000`; Dockerfile sets `8080`. Azure Container Apps ingress must target the same port. | `index.js` |
| `NODE_ENV` | Optional | No | Node.js environment mode. Set to `production` in the Dockerfile. Affects Razorpay key-mode warnings and Express behaviour. | `index.js` |

---

## Supabase

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `SUPABASE_URL` | **Required** | No | Full URL of your Supabase project (`https://<project-ref>.supabase.co`). Used for the database client AND to derive the JWKS endpoint (`{SUPABASE_URL}/auth/v1/.well-known/jwks.json`) for verifying asymmetric user JWTs. | `lib/supabase.js`, `middleware/auth.js`, `index.js` |
| `SUPABASE_SERVICE_KEY` | **Required** | **Yes** | Supabase service-role key. Bypasses Row Level Security for all backend DB writes. Never expose to any client. Find in: Supabase Dashboard → Settings → API → `service_role` key. | `lib/supabase.js`, `index.js` |
| `SUPABASE_ANON_KEY` | Optional | No | Supabase anonymous key. Present in `.env` but not read by any backend route at runtime. May be used by development utility scripts. | `.env` only |
| `SUPABASE_JWT_SECRET` | Optional | **Yes** | Signing secret for legacy HS256 JWTs. Current Supabase projects issue asymmetric ES256/RS256 tokens, which are verified via JWKS and do NOT require this. Set it only if you need HS256 token support. Find in: Supabase Dashboard → Settings → API → JWT Secret. **Recommended**: set it anyway so the backend can verify HS256 tokens (e.g. API keys) on Azure without the Vercel fail-closed guard. | `middleware/auth.js`, `index.js` |

---

## Razorpay

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `RAZORPAY_KEY_ID` | **Required** | No | Razorpay API key ID (`rzp_live_*` or `rzp_test_*`). | `index.js`, `lib/paymentService.js` |
| `RAZORPAY_KEY_SECRET` | **Required** | **Yes** | Razorpay API key secret. Used to sign order creation requests. | `index.js`, `lib/paymentService.js` |
| `RAZORPAY_WEBHOOK_SECRET` | **Required** | **Yes** | Razorpay webhook signing secret. Used to verify HMAC-SHA256 signatures on incoming webhook events (`/api/payment/webhook`). Without this, payment webhook processing is disabled. Set in: Razorpay Dashboard → Account & Settings → Webhooks. | `lib/paymentWebhookHandler.js` |

---

## Payment Reconciliation (Scheduled Job)

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `CRON_SECRET` | **Required for cron** | **Yes** | Bearer token that must accompany scheduled calls to `GET /api/payment/reconcile`. On Vercel this was sent automatically; on Azure you must configure your scheduler to send `Authorization: Bearer <CRON_SECRET>`. | `index.js` |
| `RECONCILE_CRON_SECRET` | Optional | **Yes** | Alternative secret for the reconciliation endpoint (checked via `x-reconcile-secret` header). Can be used instead of `CRON_SECRET`. At least one must be set for the reconcile job to work. | `index.js` |

> **Azure Note:** Vercel cron (`vercel.json` → `0 2 * * *`) does not exist on Azure. You must schedule an external HTTP call. Options: Azure Container Apps Job, Azure Logic Apps, or any external cron. See `AZURE_DEPLOYMENT_GUIDE.md`.

---

## Firebase Cloud Messaging (Push Notifications)

> **Azure Note:** The backend can load service account credentials either from a JSON **file path** or from an env var containing the **entire JSON string**. For Azure Container Apps, always use the `_JSON` env vars — do not try to mount the JSON files.

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `FCM_SERVICE_ACCOUNT_RESTAURANT_JSON` | **Required for push** | **Yes** | Full content of the Firebase service account JSON for the Restaurant app, as a single-line JSON string. Takes precedence over `FCM_SERVICE_ACCOUNT_RESTAURANT`. Copy the entire JSON file contents into this variable. | `lib/fcmService.js` |
| `FCM_SERVICE_ACCOUNT_PARTNER_JSON` | **Required for push** | **Yes** | Full content of the Firebase service account JSON for the Partner app, as a single-line JSON string. Takes precedence over `FCM_SERVICE_ACCOUNT_PARTNER`. | `lib/fcmService.js` |
| `FCM_SERVICE_ACCOUNT_RESTAURANT` | Optional | **Yes** | File path to the restaurant Firebase service account JSON. Only used when `FCM_SERVICE_ACCOUNT_RESTAURANT_JSON` is not set (local dev). | `lib/fcmService.js` |
| `FCM_SERVICE_ACCOUNT_PARTNER` | Optional | **Yes** | File path to the partner Firebase service account JSON. Only used when `FCM_SERVICE_ACCOUNT_PARTNER_JSON` is not set (local dev). | `lib/fcmService.js` |

---

## Cloudflare R2 (Image Storage)

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `R2_ENDPOINT` | **Required** | No | Cloudflare R2 endpoint URL (`https://<account_id>.r2.cloudflarestorage.com`). | `routes/upload.js` |
| `R2_ACCESS_KEY_ID` | **Required** | **Yes** | R2 API token access key ID. | `routes/upload.js` |
| `R2_SECRET_ACCESS_KEY` | **Required** | **Yes** | R2 API token secret access key. | `routes/upload.js` |
| `R2_BUCKET_NAME` | **Required** | No | Name of the R2 bucket storing media assets. | `routes/upload.js` |
| `R2_PUBLIC_URL` | **Required** | No | Public CDN base URL for the R2 bucket (e.g. `https://cdn.niva2026.in` or `https://pub-xxxx.r2.dev`). No trailing slash. | `routes/upload.js` |

---

## Email (Nodemailer / Gmail)

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `EMAIL_USER` | Optional | No | Gmail address used to send order notifications. | `lib/emailService.js`, `index.js` |
| `EMAIL_PASS` | Optional | **Yes** | Gmail app-specific password (not your Google account password). | `lib/emailService.js` |
| `ADMIN_EMAIL` | Optional | No | Recipient address for admin order notifications. | `index.js` |
| `PARTNER_EMAIL` | Optional | No | Recipient address for partner order notifications. | `index.js` |

> If email variables are unset the server starts normally but email notifications are silently skipped. A warning is printed at startup.

---

## Rate Limiting (Upstash Redis — Optional)

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `UPSTASH_REDIS_REST_URL` | Optional | No | Upstash Redis REST URL for distributed rate limiting. When not set, the backend falls back to per-instance in-memory limiting. Recommended for multi-instance Azure deployments. | `lib/rateLimiter.js` |
| `UPSTASH_REDIS_REST_TOKEN` | Optional | **Yes** | Upstash Redis REST token (bearer token for the REST API). | `lib/rateLimiter.js` |

---

## OTP (Delivery Verification)

| Variable | Required | Secret | Purpose | Used in |
|----------|----------|--------|---------|---------|
| `DELIVERY_OTP_PEPPER` | Optional | **Yes** | Additional pepper mixed into Room / Block Delivery OTP hashes. If unset, `SUPABASE_SERVICE_KEY` is used as a fallback pepper (server-only). | `lib/deliveryOtpService.js` |

---

## Variables NOT Used at Runtime

The following variables are present in `.env` but are not read by any production API route. They were used by local development utility scripts (`create-admin.js`, `create-partner.js`, etc.) and are not needed in the Docker container.

| Variable | Note |
|----------|------|
| `ADMIN_PHONE` | Local dev script only |
| `ADMIN_PASSWORD` | Local dev script only |
| `PARTNER_PHONE` | Local dev script only |
| `PARTNER_PASSWORD` | Local dev script only |
| `GOOGLE_CLIENT_ID` | Referenced in `.env` but not in any source file |
| `GOOGLE_CLIENT_SECRET` | Referenced in `.env` but not in any source file |
| `GOOGLE_CALLBACK_URL` | Referenced in `.env` but not in any source file |
| `FRONTEND_URL` | In `.env.example` but CORS config uses hardcoded origins |
| `VERCEL` | Set automatically by Vercel; must NOT be set on Azure |

---

## Summary: Minimum Required Set for Azure

```
SUPABASE_URL=
SUPABASE_SERVICE_KEY=
SUPABASE_JWT_SECRET=
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
CRON_SECRET=
R2_ENDPOINT=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET_NAME=
R2_PUBLIC_URL=
FCM_SERVICE_ACCOUNT_RESTAURANT_JSON=
FCM_SERVICE_ACCOUNT_PARTNER_JSON=
EMAIL_USER=
EMAIL_PASS=
ADMIN_EMAIL=
PARTNER_EMAIL=
PORT=8080
NODE_ENV=production
```
