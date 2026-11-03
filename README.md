# Tracebeam

**Zero-config observability for Express and Fastify.** Install the SDK, point it at a collector, and every request, job, error, log line, query and runtime sample streams into a dashboard. You don't wire spans by hand, run a separate collector, design a schema or build dashboards.

Tracebeam is modelled on the product shape of [NestJS Observe](https://www.observe.nestjs.com/), adapted to plain Express 4/5 and Fastify 4/5 apps and fully self-hosted. It is an independent project, not affiliated with NestJS.

```
your Express / Fastify app ──@tracebeam/node──▶  tracebeam server  ──▶  dashboard · alerts · MCP
     (auto-instrumented)       gzip batches         (Node + SQLite)        (React, served by the server)
```

![Overview](docs/screenshots/overview.png)

| | |
|---|---|
| ![Distributed execution](docs/screenshots/execution-distributed.png) | ![Error with source](docs/screenshots/execution-error.png) |
| ![Operation](docs/screenshots/operation.png) | ![Releases](docs/screenshots/releases.png) |
| ![Service map](docs/screenshots/service-map.png) | ![Profiler](docs/screenshots/profiler.png) |

## What you get

| Area | What's captured / shown |
|---|---|
| **Requests** | Every HTTP route by **route template** (`GET /orders/:id`), throughput by status, avg/p50/p95/p99, failure rate (5xx only), latency histogram, release markers on charts. Analytics → Operation → Execution drill-down. |
| **Tracing** | Waterfall of middleware, handlers, instrumented class methods, `pg`/`mysql2`/`ioredis` queries, and outbound `http`/`https`/`fetch` calls. Shows **own time vs total time** and collapses repeated spans (N+1). **Distributed tracing** via W3C `traceparent`, merged across services into one waterfall. |
| **Errors** | Unhandled vs handled (a 4xx from your code is your API working), grouped into defects by class and stack shape, **failing source lines inline**, first/last seen, the release that introduced it, affected users, resolve/ignore/reopen. |
| **Logs** | `console`, pino (`tracebeam.pino()`) and `tracebeam.log()`, each tied to the trace that wrote it. Shown on the execution timeline, with search, level filters and live tail. |
| **Jobs** | `tracebeam.job()`, `tracebeam.cron()`, `tracebeam.bullmq()`: runs, failures, queue wait, attempts. |
| **Functions** | Own time per handler, middleware and class method (`tracebeam.instrument(OrdersService)`), plus share of total own time. |
| **Queries** | Statements with values stripped in-process, calls per request, p95, N+1 suspects, outbound hosts. |
| **Users** | Per-user failure rate, activity replay grouped into sessions, common paths, roll-up by customer (email domain). |
| **Profiler** | CPU, RSS, heap, event-loop delay p99 and utilization, and GC per instance. Click a memory or event-loop spike to rank the operations running at that moment by deviation from their baseline. |
| **Custom metrics** | Counters, gauges and summaries with labels. |
| **Releases** | Each `serviceVersion` compared with the previous one. Verdict is **Regression / Changed / Clean / Not enough data**, with evidence (new error groups, routes that went quiet, latency) and **what changed in the code** (queries/methods/hosts that are new, gone, more frequent or slower). |
| **Service map** | Applications, queues, databases and external hosts drawn from real traffic. Line weight shows volume; edges turn red above 1% and 5% errors. |
| **Alerts** | Request error rate, p95/avg latency, throughput, job failure rate and queue wait, telemetry/job silence, log patterns, new error groups, event loop, memory, CPU and custom metrics. Each rule uses a fixed threshold **or anomaly detection**. Notifications go to in-app, Slack or a webhook, with mute schedules, an option to auto-open issues, and a history with per-channel delivery. Starter rules are created on first run. |
| **Issues** | Create an issue from an error, an execution or an alert. Each has an incident record and a **"Did a release fix this?"** check. Resolved issues go to *Verifying*, then close or reopen on their own. |
| **Agent hand-off** | **Copy agent prompt** on failed or slow executions gives a markdown brief with the error, source lines, top spans by self time and logs. |
| **MCP server** | Read-only, 22 tools (`get_overview`, `list_operations`, `get_execution`, `get_trace`, `list_error_groups`, `get_release_verdict`, `verify_fix`, …) so Claude Code, Cursor and similar clients can query your telemetry. |

## Quick start

Requires **Node.js 22.13+** for the server, which uses the built-in `node:sqlite` with no native modules. The SDK runs on Node 18.19+.

```bash
npm install
npm run build          # builds the dashboard into packages/server/public (already built in this repo)
npm start              # http://localhost:4319 — prints your ingest key
```

To explore without an app, load 24 hours of realistic demo data:

```bash
npm run seed           # or: npm start -- --seed
```

### Connect an Express app

```js
// first lines of server.js
const tracebeam = require('@tracebeam/node').init({
  serviceId: 'shop-api',                     // or TRACEBEAM_SERVICE
  serviceVersion: process.env.GIT_SHA,       // enables Releases
  http: { getUserId: (req) => req.user?.id },
});
const express = require('express');
// …your app, unchanged
```

```bash
TRACEBEAM_KEY=tb_live_… TRACEBEAM_ENDPOINT=http://localhost:4319 node server.js
```

### Connect a Fastify app

```js
const tracebeam = require('@tracebeam/node').init({ serviceId: 'billing' });
const Fastify = require('fastify');
const app = Fastify({ logger: { ...tracebeam.pino() } }); // optional: forward Fastify's logs
// Instances are detected automatically through diagnostics_channel.
// Explicit form if you prefer: await app.register(tracebeam.fastify)
```

### Zero code

```bash
TRACEBEAM_KEY=… TRACEBEAM_ENDPOINT=… TRACEBEAM_SERVICE=api node -r @tracebeam/node/register server.js
node --import @tracebeam/node/register server.mjs     # ESM
```

### Full demo (two services, Postgres, Redis, traffic)

```bash
DATABASE_URL=postgres://postgres@localhost:5432/postgres REDIS_URL=redis://localhost:6379 npm run demo
```

This starts the collector, `examples/express-shop` (Express 5 + pg + ioredis, with explicit init, deliberate bugs, an N+1 query, jobs and metrics) and `examples/fastify-billing` (Fastify 5 + pg, zero-code via `-r`), then generates traffic. Checkout calls billing, so you get distributed traces.

### Docker

```bash
docker compose up -d   # collector + dashboard on :4319, data in a volume
```

## SDK reference (`@tracebeam/node`)

| Option | Default | |
|---|---|---|
| `appKey` | `TRACEBEAM_KEY` | Ingest key from **Setup & settings** |
| `endpoint` | `TRACEBEAM_ENDPOINT` or `http://localhost:4319` | Collector URL |
| `serviceId` | `TRACEBEAM_SERVICE` or package name | |
| `serviceVersion` | `TRACEBEAM_VERSION`, `GIT_SHA`, package version | Tags every request with its release |
| `tracesSampleRate` | `1` | Share of executions that keep full spans. Failed and slow executions always keep them. Counts are always exact. |
| `flushInterval` | `5000` | ms between batches (gzip) |
| `runtimeMetricsInterval` | `15000` | ms between runtime samples |
| `forwardLogs` | `true` | Forward console output |
| `spanCollapse` | `{ threshold: 20, keepSlowest: 3 }` | `false` keeps every span |
| `sourceContext` | `{ linesOfContext: 5, maxFrames: 5 }` | Source lines on in-app frames |
| `redaction` | on | Built-in key and pattern redaction (auth headers, cookies, bearer/JWT, AWS keys, PEM, card numbers) plus your own `keys` and `patterns` |
| `http.ignore` | `['/favicon.ico']` | Strings, regexes, `{ method, path }` or predicates |
| `http.getUserId` | `req.user.id`/`sub` | Users view |
| `http.capture` | headers on failure | `{ headers: [...], body: true \| { maxBytes }, slowerThanMs: 2000 }` |
| `instrument` | all on | Toggle `http`, `fetch`, `express`, `fastify`, `pg`, `mysql2`, `ioredis`, `console` |
| `enabled` | `true` | `false` makes the SDK a no-op |

API: `span(name, fn)`, `startSpan(name)`, `wrap(name, fn)`, `instrument(Class)`, `tag(k, v)`, `setUser(id)`, `captureError(err)`, `log(level, msg, attrs)`, `job(name, fn, opts)`, `cron(name, fn)`, `bullmq(processor)`, `metrics.counter|gauge|summary(name, labels)`, `pino()`, `fastify` (plugin), `flush()`. TypeScript types are included.

How it works: the SDK gives every incoming request on any `http`/`https` server its own `AsyncLocalStorage` context, so plain `http.createServer` apps are traced too. Express is instrumented through its public `Router`/`Route` prototypes, preserving handler arity so error handlers still work. Fastify is instrumented via `onRoute`/`onRequest`/`onError` hooks. Database drivers are patched at the prototype level. Telemetry the SDK can't send because of a crash is spooled to disk and sent on next start.

## Server reference (`@tracebeam/server`)

| Env | Default | |
|---|---|---|
| `PORT` | `4319` | |
| `TRACEBEAM_DB` | `./.tracebeam/tracebeam.db` | SQLite file |
| `TRACEBEAM_PASSWORD` | — | Protects the dashboard and API with a session cookie |
| `TRACEBEAM_RETENTION_DAYS` | `7` | |
| `TRACEBEAM_PUBLIC_URL` | — | Used in alert links |
| `TRACEBEAM_OPEN_INGEST` | `false` | Accept telemetry without a key |
| `TRACEBEAM_DEFAULT_KEY` | random | Fixed ingest key on first run |

CLI: `tracebeam [start] [--port] [--db] [--seed]`, `tracebeam seed [--hours 24] [--rpm 40]`, `tracebeam keys`.

### MCP

Copy the config from **Setup & settings**, or:

```bash
claude mcp add --transport http tracebeam http://localhost:4319/mcp --header "Authorization: Bearer <mcp token>"
```

The token can only read. Rotating it from the dashboard revokes the old one.

## Project layout

```
packages/sdk         @tracebeam/node — the instrumentation SDK (CommonJS, zero dependencies)
packages/server      @tracebeam/server — Fastify collector, query API, alerts, issues, MCP, demo seeder
packages/dashboard   React + Vite + Tailwind + Recharts UI (built into packages/server/public)
examples/            express-shop (Express 5) and fastify-billing (Fastify 5)
scripts/             demo launcher and traffic generator
```

## Tests

```bash
npm test
```

The tests run the SDK against real Express 5 and Fastify 5 servers and a stub collector, covering route templates, span kinds and nesting, self time, distributed parent/child links, errors with source context, redaction, jobs, logs and metrics. They also cover the server: ingest auth and gzip, every read endpoint on seeded data, release verdicts, alert transitions, issue verification, MCP, password protection and webhook delivery.

## Differences from NestJS Observe, and current limits

- Attribution is by **function and middleware name** and by classes you pass to `tracebeam.instrument()`. Express and Fastify have no DI container to discover classes automatically.
- Single tenant: one installation is one project. Multiple ingest keys are supported, but teams, SSO and billing are not.
- Not included: email notifications (use the webhook or Slack channels), public status pages, SLO burn-rate objects, and production "rules".
- SQLite is fine for a few million events a day on one box. For more, put the collector behind a queue or shard by service.
- Only `pg`, `mysql2` and `ioredis` are auto-instrumented. Wrap other clients (Prisma, Mongo) with `tracebeam.wrap()` or `tracebeam.span()`.
