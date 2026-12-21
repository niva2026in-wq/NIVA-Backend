# NIVA Backend â€” Azure Container Apps Deployment Guide

**Purpose:** Step-by-step guide to migrate the NIVA Express backend from Vercel to Azure Container Apps.

**Safety principle:** The existing Vercel deployment continues running throughout. Do not cut over until the Azure backend has been fully tested.

---

## Infrastructure Reference

| Resource | Value |
|----------|-------|
| Azure Subscription | Azure for Students |
| Resource Group | `rg-niva-production-india-sc` |
| Container Registry | `nivaacr` (nivaacr.azurecr.io) |
| Container App | `niva-backend` |
| Container Apps Environment | `niva-production-env` |
| Region | East Asia |
| Workload Profile | Consumption |
| Azure CA URL | `https://niva-backend.orangedune-d5de05d4.eastasia.azurecontainerapps.io` |

---

## Prerequisites (What You Must Do Before Running Commands)

### 1. Install Azure CLI
```
https://learn.microsoft.com/en-us/cli/azure/install-azure-cli
```
Verify: `az --version`

### 2. Install Docker Desktop
```
https://www.docker.com/products/docker-desktop/
```
Verify: `docker --version`

### 3. Prepare Firebase service account JSON strings

You have two Firebase service account JSON files in `NIVA-Backend/`:
- `niva-restaurant-service-account.json`
- `niva-partner-service-account.json`

These files must NOT go into the Docker image (they are in `.dockerignore`). Instead, convert them to single-line JSON strings and set them as environment variables.

**PowerShell commands to generate the env var values:**
```powershell
# Restaurant service account (copy the output â€” it is the value of FCM_SERVICE_ACCOUNT_RESTAURANT_JSON)
(Get-Content "c:\Projects\demo\NIVA-Backend\niva-restaurant-service-account.json" -Raw).Replace("`r`n","").Replace("`n","") | Write-Output

# Partner service account (copy the output â€” it is the value of FCM_SERVICE_ACCOUNT_PARTNER_JSON)
(Get-Content "c:\Projects\demo\NIVA-Backend\niva-partner-service-account.json" -Raw).Replace("`r`n","").Replace("`n","") | Write-Output
```

Keep these strings safe â€” they are secrets.

---

## Step 1 â€” Collect All Secret Values

Before configuring Azure, have all these values ready. See `ENVIRONMENT_VARIABLES.md` for where to find each one.

```
SUPABASE_URL            = https://<project-ref>.supabase.co
SUPABASE_SERVICE_KEY    = <service role key from Supabase Dashboard>
SUPABASE_JWT_SECRET     = <JWT secret from Supabase Dashboard â†’ Settings â†’ API>
RAZORPAY_KEY_ID         = rzp_live_...
RAZORPAY_KEY_SECRET     = <Razorpay secret>
RAZORPAY_WEBHOOK_SECRET = <Razorpay webhook secret>
CRON_SECRET             = <generate a long random string>
R2_ENDPOINT             = https://<account_id>.r2.cloudflarestorage.com
R2_ACCESS_KEY_ID        = <R2 access key>
R2_SECRET_ACCESS_KEY    = <R2 secret key>
R2_BUCKET_NAME          = <bucket name>
R2_PUBLIC_URL           = https://cdn.niva2026.in (or your R2 public URL)
FCM_SERVICE_ACCOUNT_RESTAURANT_JSON = <single-line JSON from step above>
FCM_SERVICE_ACCOUNT_PARTNER_JSON    = <single-line JSON from step above>
EMAIL_USER              = <gmail address>
EMAIL_PASS              = <gmail app password>
ADMIN_EMAIL             = <admin email>
PARTNER_EMAIL           = <partner email>
```

---

## Step 2 â€” Azure Portal Configuration (Do This First)

**You must do this in the Azure Portal before deploying the image.**

### 2a. Configure Container App environment variables

1. Open Azure Portal â†’ Resource Groups â†’ `rg-niva-production-india-sc`
2. Open Container App `niva-backend`
3. Go to **Settings â†’ Containers**
4. Click **Edit and deploy** â†’ select the existing container
5. Go to the **Environment variables** tab
6. Add every variable from the list in Step 1 as a **secret-reference** or **plain value**:
   - Sensitive values (keys, passwords, secrets): add as Container App secrets first (Settings â†’ Secrets), then reference them as `secretref:<name>` in environment variables
   - Non-sensitive values (URLs, names): add as plain environment variables directly
7. Add these two additional runtime variables:
   - `PORT` = `8080`
   - `NODE_ENV` = `production`
8. **Do NOT set** `VERCEL` â€” this variable must be absent on Azure

### 2b. Configure Container App ingress

1. In the Container App â†’ **Settings â†’ Ingress**
2. Set **Target port** to `8080` (must match `PORT`)
3. Confirm **External traffic** is enabled
4. Confirm **Transport** is `HTTP/1.1` or `Auto`

### 2c. Configure health probes

1. In the Container App â†’ **Monitoring â†’ Health probes** (or under container settings)
2. Set **Liveness probe**:
   - Protocol: HTTP
   - Path: `/health`
   - Port: `8080`
   - Initial delay: `15` seconds
   - Period: `30` seconds
   - Failure threshold: `3`
3. Set **Readiness probe**:
   - Protocol: HTTP
   - Path: `/api/health`
   - Port: `8080`
   - Initial delay: `10` seconds
   - Period: `30` seconds

---

## Step 3 â€” Authenticate with Azure CLI

Run these commands yourself in a terminal:

```powershell
# Log in to Azure
az login

# Verify correct subscription is active
az account show

# If not on the right subscription, set it
az account set --subscription "Azure for Students"
```

---

## Step 4 â€” Log in to Azure Container Registry

```powershell
# Log in to ACR (uses your Azure credentials)
az acr login --name nivaacr
```

---

## Step 5 â€” Build the Docker Image Locally (Test Build)

Run these commands from the NIVA-Backend directory:

```powershell
cd c:\Projects\demo\NIVA-Backend

# Build the image locally (uses NIVA-Backend/ as context)
docker build -t nivaacr.azurecr.io/niva-backend:latest .

# If you want to tag with a version as well
docker build -t nivaacr.azurecr.io/niva-backend:v1.0 -t nivaacr.azurecr.io/niva-backend:latest .
```

---

## Step 6 â€” Run and Test the Container Locally

**Prerequisite:** Create a local `.env.docker` file (NOT committed) with real values:

```
# c:\Projects\demo\NIVA-Backend\.env.docker  â€” DO NOT COMMIT
PORT=8080
NODE_ENV=production
SUPABASE_URL=...
SUPABASE_SERVICE_KEY=...
SUPABASE_JWT_SECRET=...
RAZORPAY_KEY_ID=...
RAZORPAY_KEY_SECRET=...
RAZORPAY_WEBHOOK_SECRET=...
CRON_SECRET=...
R2_ENDPOINT=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET_NAME=...
R2_PUBLIC_URL=...
FCM_SERVICE_ACCOUNT_RESTAURANT_JSON=...
FCM_SERVICE_ACCOUNT_PARTNER_JSON=...
EMAIL_USER=...
EMAIL_PASS=...
ADMIN_EMAIL=...
PARTNER_EMAIL=...
```

**Run the container:**

```powershell
docker run -d `
  --name niva-backend-test `
  --env-file c:\Projects\demo\NIVA-Backend\.env.docker `
  -p 8080:8080 `
  nivaacr.azurecr.io/niva-backend:latest
```

**Test the health endpoint:**

```powershell
# Simple liveness check (no DB, should respond immediately)
Invoke-WebRequest -Uri http://localhost:8080/health -UseBasicParsing

# Full health check (queries Supabase)
Invoke-WebRequest -Uri http://localhost:8080/api/health -UseBasicParsing
```

**Test an existing API endpoint (unauthenticated public route):**

```powershell
# Test the public pricing config endpoint
Invoke-WebRequest -Uri http://localhost:8080/api/pricing/public-config -UseBasicParsing
```

**Inspect container logs:**

```powershell
docker logs niva-backend-test

# Follow logs live
docker logs -f niva-backend-test
```

**Stop and remove the test container:**

```powershell
docker stop niva-backend-test
docker rm niva-backend-test
```

---

## Step 7 â€” Push Image to ACR

```powershell
# Push latest tag
docker push nivaacr.azurecr.io/niva-backend:latest

# Push version tag if you created one
docker push nivaacr.azurecr.io/niva-backend:v1.0
```

---

## Step 8 â€” Update the Container App to Use the New Image

```powershell
az containerapp update `
  --name niva-backend `
  --resource-group rg-niva-production-india-sc `
  --image nivaacr.azurecr.io/niva-backend:latest
```

If the Container App does not already have ACR pull credentials configured:

```powershell
# Enable system-assigned managed identity on the Container App
az containerapp identity assign `
  --name niva-backend `
  --resource-group rg-niva-production-india-sc `
  --system-assigned

# Grant the Container App's identity the AcrPull role on the registry
# (Get the principal ID from the previous command output)
$PRINCIPAL_ID = (az containerapp identity show `
  --name niva-backend `
  --resource-group rg-niva-production-india-sc `
  --query principalId -o tsv)

$ACR_ID = (az acr show `
  --name nivaacr `
  --query id -o tsv)

az role assignment create `
  --assignee $PRINCIPAL_ID `
  --role AcrPull `
  --scope $ACR_ID
```

Then update again after granting the role.

---

## Step 9 â€” Verify the Azure Deployment

```powershell
# Check the Container App status
az containerapp show `
  --name niva-backend `
  --resource-group rg-niva-production-india-sc `
  --query "properties.runningStatus" -o tsv

# Test the health endpoint on Azure
Invoke-WebRequest -Uri https://niva-backend.orangedune-d5de05d4.eastasia.azurecontainerapps.io/health -UseBasicParsing

# Test the full health check on Azure
Invoke-WebRequest -Uri https://niva-backend.orangedune-d5de05d4.eastasia.azurecontainerapps.io/api/health -UseBasicParsing
```

---

## Step 10 â€” Configure the Razorpay Webhook (New URL)

After confirming the Azure backend is healthy:

1. Open Razorpay Dashboard â†’ Account & Settings â†’ Webhooks
2. Add a new webhook (or update the existing one):
   - URL: `https://niva-backend.orangedune-d5de05d4.eastasia.azurecontainerapps.io/api/payment/webhook`
   - Secret: Same `RAZORPAY_WEBHOOK_SECRET` already configured
   - Events: `payment.captured`, `payment.failed`, `order.paid`
3. Keep the Vercel webhook active until cutover is confirmed

---

## Step 11 â€” Schedule the Payment Reconciliation Job

The Vercel cron (`0 2 * * *` â†’ `GET /api/payment/reconcile`) does not exist on Azure. You must create a replacement.

### Option A â€” Azure Container Apps Job (Recommended)

```powershell
# Create a cron job that calls the reconcile endpoint daily at 02:00 UTC
az containerapp job create `
  --name niva-reconcile-job `
  --resource-group rg-niva-production-india-sc `
  --environment niva-production-env `
  --trigger-type Schedule `
  --cron-expression "0 2 * * *" `
  --image mcr.microsoft.com/azure-cli `
  --cpu 0.25 --memory 0.5Gi `
  --env-vars "CRON_SECRET=<your-cron-secret>" `
  --command "curl" `
  --args "-s", "-o", "/dev/null", "-w", "%{http_code}", "-H", "Authorization: Bearer $(CRON_SECRET)", "https://niva-backend.orangedune-d5de05d4.eastasia.azurecontainerapps.io/api/payment/reconcile"
```

### Option B â€” External Cron Service

Use any HTTPS cron service (e.g. cron-job.org) to call:

```
GET https://niva-backend.orangedune-d5de05d4.eastasia.azurecontainerapps.io/api/payment/reconcile
Header: Authorization: Bearer <your CRON_SECRET>
Schedule: 0 2 * * * (daily at 02:00 UTC)
```

---

## Step 12 â€” Cutover (Do This Last, After Full Testing)

Only after:
- `/health` returns `{"status":"ok"}` on Azure
- `/api/health` returns `{"status":"healthy"}` on Azure
- Order creation works end-to-end on Azure (manual test)
- Razorpay webhook verified on Azure

Then:

### Update mobile apps and frontend
The mobile apps (`mobile/customer`, `mobile/restaurant`, `mobile/partner`) have the API base URL hardcoded or in env files. Update them to point to the Azure CA URL:

```
https://niva-backend.orangedune-d5de05d4.eastasia.azurecontainerapps.io
```

If you want a stable custom domain (instead of the auto-generated Azure CA URL), configure a custom domain on the Container App and update DNS.

### Update Razorpay webhook
Remove the Vercel webhook URL after confirming the Azure one is receiving events.

### Keep Vercel running temporarily
Leave the Vercel deployment live until all clients have been updated and traffic has fully migrated.

---

## Unresolved Compatibility Issues

| Issue | Severity | Notes |
|-------|----------|-------|
| In-memory rate limiting | Low | Each container instance has its own counter. For multi-instance scaling, configure Upstash Redis (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`). Without it, rate limits are per-instance only. |
| Vercel cron replacement | Medium | The nightly reconciliation job (`/api/payment/reconcile`) is not auto-scheduled on Azure. You must create an Azure CA Job or external cron. See Step 11. |
| Azure CA URL is auto-generated | Low | `orangedune-d5de05d4.eastasia.azurecontainerapps.io` is not a memorable hostname. Consider configuring a custom domain. |
| Region latency | Low | East Asia is geographically distant from India. If users experience increased latency, consider migrating to an India region (Central India or South India) in a future iteration. |
| CORS config is hardcoded | Low | `allowedOrigins` in `index.js` lists specific origins. If the frontend URL changes, `index.js` must be updated and redeployed. The current list includes `niva2026.in` and `niva-frontend.vercel.app`, which are correct for now. |

---

## Summary of All Code Changes Made

| File | Change | Reason |
|------|--------|--------|
| `index.js` | Added `GET /health` endpoint (line ~209) | Lightweight liveness probe without DB dependency for Azure CA health probes |
| `index.js` | Captured `app.listen()` return value as `const server` | Required for graceful shutdown |
| `index.js` | Added `gracefulShutdown()` + `SIGTERM`/`SIGINT` handlers (end of file) | Azure CA sends SIGTERM before stopping containers; without this, in-flight requests are abruptly killed |
| `Dockerfile` | Created (new file) | Container build definition |
| `.dockerignore` | Created (new file) | Prevents secrets and dev files from entering the image |
| `ENVIRONMENT_VARIABLES.md` | Created (new file) | Documents all env vars for Azure configuration |
| `AZURE_DEPLOYMENT_GUIDE.md` | This file | Deployment guide |

**No business logic was changed. No routes were removed. No dependencies were added or removed.**
