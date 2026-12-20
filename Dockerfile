# Obzerver server: collector, API, alerting, MCP and dashboard in one image.
#
#   docker build -t obzerver .
#   docker run -d -p 4319:4319 -v obzerver-data:/data obzerver
#
# Data lives in /data (SQLite). Run exactly one container per volume.

# ---------------------------------------------------------------- build
# 0.31.6: the build stage runs on the builder's own platform, never under emulation. Its output is platform-independent
# (JavaScript, the dashboard's static files, and production dependencies installed with --ignore-scripts, none of them
# native), so an arm64 image takes it as is. Running Node under QEMU for arm64 crashed (Illegal instruction).
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app

# Install dependencies first so this layer is cached when only source changes.
# --ignore-scripts: nothing the image builds needs an install script, and the SDK's test-only native modules
# (better-sqlite3 for the Prisma and Drizzle tests) would otherwise try to compile, which Alpine has no
# toolchain for.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/server/package.json packages/server/
COPY packages/dashboard/package.json packages/dashboard/
RUN npm ci --workspace @obzerver/node --workspace @obzerver/server --workspace @obzerver/dashboard \
      --include-workspace-root --ignore-scripts --no-audit --no-fund

COPY packages/sdk packages/sdk
COPY packages/server packages/server
COPY packages/dashboard packages/dashboard
RUN npm run build -w @obzerver/node \
 && npm run build -w @obzerver/server \
 && npm run build -w @obzerver/dashboard

# Production dependencies only, for the server and the SDK it depends on. npm keeps a package under
# packages/server/node_modules when a test-only package at the root needs another version of it (0.29.2:
# @fastify/static 11 for the server, 10 for mercurius); those are the server's, so they go over the root ones.
RUN rm -rf node_modules \
 && npm ci --omit=dev --ignore-scripts --workspace @obzerver/server --workspace @obzerver/node --no-audit --no-fund \
 && if [ -d packages/server/node_modules ]; then cp -a packages/server/node_modules/. node_modules/; fi \
 && rm -rf node_modules/@obzerver \
 && mkdir -p node_modules/@obzerver \
 && cp -r packages/sdk node_modules/@obzerver/node \
 && rm -rf node_modules/@obzerver/node/src node_modules/@obzerver/node/test node_modules/@obzerver/node/node_modules

# ---------------------------------------------------------------- runtime
FROM node:22-alpine

# 0.31.6: the latest Alpine fixes (BusyBox and the rest), and no package managers. The server runs as `node dist/cli.js`
# and never calls npm, npx, yarn or corepack; the base image ships them with their own dependencies (tar, cross-spawn,
# sigstore…), which were most of what image scanners reported. Dependencies are installed in the build stage above.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /root/.npm /tmp/*

ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Obzerver" \
      org.opencontainers.image.description="Zero-config observability for Express and Fastify: collector, dashboard, alerts, SLOs, status pages and MCP" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/kfiross/obzerver" \
      org.opencontainers.image.url="https://github.com/kfiross/obzerver"

ENV NODE_ENV=production \
    PORT=4319 \
    HOST=0.0.0.0 \
    OBZERVER_DB=/data/obzerver.db \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages/server/package.json ./package.json
COPY --from=build --chown=node:node /app/packages/server/dist ./dist
COPY --from=build --chown=node:node /app/packages/server/public ./public

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4319

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

# Node is PID 1; the server handles SIGTERM itself and closes the database cleanly.
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["start"]
