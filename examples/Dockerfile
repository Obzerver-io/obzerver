# Image for the example apps and the traffic generator, used by docker-compose.demo.yml.
# One image, three commands (see the compose file). TypeScript runs directly on Node 22.18+.
FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/
COPY examples/express-shop/package.json examples/express-shop/
COPY examples/fastify-billing/package.json examples/fastify-billing/
RUN npm ci --workspace @obzerver/node --workspace example-express-shop --workspace example-fastify-billing \
      --include-workspace-root --no-audit --no-fund

COPY packages/sdk packages/sdk
RUN npm run build -w @obzerver/node

COPY examples/express-shop examples/express-shop
COPY examples/fastify-billing examples/fastify-billing
COPY scripts/traffic.ts scripts/traffic.ts

ENV NODE_ENV=production
USER node
