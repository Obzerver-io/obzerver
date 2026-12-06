![Obzerver: know your app is healthy. Zero-config observability for Express and Fastify.](https://raw.githubusercontent.com/kfiross/obzerver/main/docs/brand/obzerver-banner.png)

# @obzerver/node

Zero-config observability SDK for **Express** and **Fastify** apps. It sends requests, traces, errors, logs, database queries, background jobs and runtime metrics to an [Obzerver](https://www.npmjs.com/package/@obzerver/server) server, with no changes to your route code.

```bash
npm install @obzerver/node
```

## Setup

The SDK must load before your app, so it can patch Express, Fastify and your database drivers.

**Option 1: zero code.** Set two environment variables and preload the SDK:

```bash
OBZERVER_KEY=obz_xxx OBZERVER_ENDPOINT=http://localhost:4319 \
  node --import @obzerver/node/register server.js
```

**Option 2: an instrument file.** Useful for setting options in code.

```ts
// instrument.ts
import { init } from '@obzerver/node';

init({
  serviceId: 'shop-api',
  appKey: process.env.OBZERVER_KEY,
  endpoint: process.env.OBZERVER_ENDPOINT,
});
```

```bash
node --import ./instrument.ts server.ts
```

With CommonJS, `require('./instrument')` as the first line of your entry file.

## What is captured automatically

- **HTTP**: every request with its route template (`/orders/:id`), status, duration, and Express middleware / Fastify hook timings.
- **Errors**: thrown errors and `next(err)` with stack and source lines.
- **Distributed traces**: outbound `http` and `fetch` calls carry `traceparent`, so calls between your services join into one trace.
- **Databases**: `pg`, `mysql2`, `ioredis`.
- **Background jobs**: BullMQ workers, `node-cron` and `cron`. Each run is a job with its own trace, failures, queue wait and attempt number.
- **Your service classes**: every method of classes exported from `*.service.ts` and `*.repository.ts` files (and their `.js` builds), shown with own time and total time.
- **Releases**: the version is inferred from CI variables or your `.git` checkout.
- **Logs**: `console.*`, plus `pino` through the `pino()` helper.
- **Runtime**: CPU, memory, event loop lag and GC.

## Optional APIs

```ts
import { job, span, instrument, setUser, tag, metrics } from '@obzerver/node';

// Any background function that isn't BullMQ / node-cron / cron
const warmCache = job('warm-cache', async () => { /* … */ });

// A custom timed span
await span('render-invoice', () => renderPdf(order));

// Classes exported from *.service.ts / *.repository.ts are timed automatically.
// Any other class: time every method as its own span
instrument(PdfRenderer);

// Attach the user and tags to the current request
setUser(req.user.id);
tag('plan', 'pro');

// Business metrics
metrics.counter('orders_created', { channel: 'web' }).inc();
```

Fastify users can also register the `fastify` plugin export instead of relying on auto-detection.

## Options

| Option | Env | Default |
|---|---|---|
| `appKey` | `OBZERVER_KEY` | required (from the dashboard's **Connect an app**, or **Settings → Keys**) |
| `endpoint` | `OBZERVER_ENDPOINT` | `http://localhost:4319` |
| `serviceId` | `OBZERVER_SERVICE` | `name` from your package.json |
| `serviceVersion` | `OBZERVER_VERSION` | Inferred: `OBZERVER_VERSION`, then a CI/platform commit (`GITHUB_SHA`, `VERCEL_GIT_COMMIT_SHA`, …), then the commit in `.git`, then a container revision (`K_REVISION`), then `version` from package.json. `false` reports none. Powers the Releases view |
| `autoInstrument` | `OBZERVER_AUTO_INSTRUMENT` | `['**/*.service.*', '**/*.repository.*']` (JS/TS extensions): classes exported from matching files are timed method by method in the Services view. `false` turns it off |
| `environment` | `OBZERVER_ENV`, `NODE_ENV` | `development` |
| `tracesSampleRate` | `OBZERVER_SAMPLE_RATE` | `1` |
| `tracePreflights` | `OBZERVER_TRACE_PREFLIGHTS` | `false`: OPTIONS requests (CORS preflights) are not recorded. Set to `true` to record them |
| `enabled` | `OBZERVER_ENABLED` | `true` |
| `instrument` | — | all on: `http`, `fetch`, `express`, `fastify`, `pg`, `mysql2`, `ioredis`, `bullmq`, `nodeCron`, `cron`, `console` |

## Requirements

- Node.js 18.19 or newer.
- Node.js 22.15+ is needed to auto-instrument BullMQ, node-cron and cron when they are loaded with ESM `import`. With `require` they work on every supported version.

## License

MIT
