# Tracebeam collector + dashboard
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY packages/server/package.json packages/server/
COPY packages/dashboard/package.json packages/dashboard/
COPY packages/sdk/package.json packages/sdk/
RUN npm install --workspace @tracebeam/server --workspace @tracebeam/dashboard --include-workspace-root=false --no-audit --no-fund
COPY packages/server packages/server
COPY packages/dashboard packages/dashboard
RUN npm run build -w @tracebeam/dashboard

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production TRACEBEAM_DB=/data/tracebeam.db PORT=4319
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/server ./packages/server
VOLUME /data
EXPOSE 4319
CMD ["node", "packages/server/bin/tracebeam.js"]
