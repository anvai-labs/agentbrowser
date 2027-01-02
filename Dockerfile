# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Build stage: install, build the workspace, and produce a self-contained
# production deployment of the API server via pnpm deploy.
# ---------------------------------------------------------------------------
FROM node:24.24.0-bookworm-slim AS build
RUN corepack enable

WORKDIR /app

# Package manifests first for dependency-layer caching.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/engine/package.json packages/engine/
COPY packages/core/package.json packages/core/
COPY packages/egress-gateway/package.json packages/egress-gateway/
COPY packages/grants/package.json packages/grants/
COPY packages/control/package.json packages/control/
COPY packages/testkit/package.json packages/testkit/
COPY packages/engine-playwright/package.json packages/engine-playwright/
COPY packages/engine-firefox/package.json packages/engine-firefox/
COPY packages/engine-obscura/package.json packages/engine-obscura/
COPY packages/engine-safari/package.json packages/engine-safari/
COPY packages/policy/package.json packages/policy/
COPY packages/policy-engine/package.json packages/policy-engine/
COPY packages/api/package.json packages/api/
COPY packages/sdk-typescript/package.json packages/sdk-typescript/
COPY packages/cli/package.json packages/cli/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/benchmarks/package.json packages/benchmarks/
COPY packages/extraction/package.json packages/extraction/
COPY packages/audit/package.json packages/audit/
COPY packages/engagement/package.json packages/engagement/

RUN pnpm install --frozen-lockfile

# Build the workspace: cross-package resolution needs dist/ present.
COPY tsconfig.json biome.json ./
COPY packages packages
RUN pnpm -r build

# Self-contained production deployment: the API package with its workspace
# dependencies inlined (real files, no workspace symlinks).
RUN pnpm --filter @agentbrowser/api deploy --prod /deploy \
  && find /deploy -type d -name cedar-wasm -path '*@cedar-policy*' -exec rm -rf '{}/esm' '{}/web' \; \
  && find /deploy -name "*.test.ts" -delete \
  && find /deploy -name "*.tsbuildinfo" -delete

# ---------------------------------------------------------------------------
# Runtime stage: the Playwright base ships Chromium and its system libraries.
# Its Node is newer than the one we test, so ours comes from the build stage. Runs as the base image's non-root user (pwuser, uid 1000).
# The service is stateless by design (ephemeral sessions, in-memory stores),
# so the container is safe under --read-only with a tmpfs on /tmp.
# ---------------------------------------------------------------------------
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199

# The server refuses a non-loopback bind without API keys unless
# AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND is set. In a container, exposure is
# already the operator's explicit decision: the image is unreachable from
# off-host until a port is published. Setting AGENTBROWSER_API_KEYS at run
# time is still strongly recommended — with keys, drop this ENV line and the
# guard enforces it.
ENV NODE_ENV=production \
    PORT=5709 \
    HOST=0.0.0.0 \
    AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# In front of the base image's own on PATH.
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build --chown=pwuser:pwuser /deploy ./

USER pwuser

EXPOSE 5709

# Liveness probe against the HTTP surface.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5709)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/bin.js"]
