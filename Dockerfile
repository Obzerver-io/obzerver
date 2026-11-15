# Obzerver collector + dashboard (v2)
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/server/package.json packages/server/
COPY packages/dashboard/package.json packages/dashboard/
RUN npm install --workspace @obzerver/node --workspace @obzerver/server --workspace @obzerver/dashboard --include-workspace-root --no-audit --no-fund
COPY packages packages
RUN npm run build -w @obzerver/node && npm run build -w @obzerver/server && npm run build -w @obzerver/dashboard \
 && npm prune --omit=dev --workspace @obzerver/server --workspace @obzerver/node

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production OBZERVER_DB=/data/obzerver.db PORT=4319
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/sdk/package.json ./packages/sdk/package.json
COPY --from=build /app/packages/sdk/dist ./packages/sdk/dist
COPY --from=build /app/packages/server/package.json ./packages/server/package.json
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/server/public ./packages/server/public
VOLUME /data
EXPOSE 4319
CMD ["node", "packages/server/dist/cli.js"]
