# ─────────────────────────────────────────────────────────────────────────────
# NIVA Backend — Production Dockerfile
# Target: Azure Container Apps (Consumption workload profile)
#
# Multi-stage build:
#   Stage 1 (deps)   — install production-only npm dependencies cleanly
#   Stage 2 (runner) — minimal runtime image, non-root user, no dev tooling
#
# Build context must be NIVA-Backend/ directory.
# Secrets are NEVER baked into the image — pass all env vars at runtime.
# ─────────────────────────────────────────────────────────────────────────────

# ── Stage 1: Dependency installation ─────────────────────────────────────────
FROM node:20-alpine AS deps

WORKDIR /app

# Copy only the manifest files first so this layer is cached unless deps change.
COPY package.json package-lock.json ./

# Install production dependencies only.
# --frozen-lockfile equivalent for npm: npm ci
RUN npm ci --only=production --no-audit --no-fund

# ── Stage 2: Production runtime ───────────────────────────────────────────────
FROM node:20-alpine AS runner

# Install dumb-init for proper PID 1 signal handling in containers.
# This ensures SIGTERM reaches Node.js and graceful shutdown works correctly.
RUN apk add --no-cache dumb-init

WORKDIR /app

# Create a non-root system user to run the application.
RUN addgroup -S niva && adduser -S niva -G niva

# Copy production node_modules from the deps stage.
COPY --from=deps --chown=niva:niva /app/node_modules ./node_modules

# Copy application source.
# .dockerignore ensures secrets, dev files, and unnecessary files are excluded.
COPY --chown=niva:niva . .

# Switch to non-root user.
USER niva

# ── Runtime configuration ─────────────────────────────────────────────────────
# Default port — Azure Container Apps ingress should target this port.
# Override at runtime via PORT environment variable if needed.
ENV PORT=8080
ENV NODE_ENV=production

# Document the port the application listens on.
EXPOSE 8080

# ── Health check ──────────────────────────────────────────────────────────────
# Azure Container Apps also provides its own health probe configuration.
# This is a Docker-level fallback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:${PORT}/health || exit 1

# ── Entrypoint ────────────────────────────────────────────────────────────────
# dumb-init wraps node so that SIGTERM is forwarded correctly.
# node index.js is the production entry point (the same start script as npm start).
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "index.js"]
