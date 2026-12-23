![Obzerver: know your app is healthy. Zero-config observability for Express and Fastify.](docs/brand/obzerver-banner.png)

# Obzerver

**Zero-config observability for Express and Fastify.** Install the SDK, point it at a collector, and every request, job, error, log line, query and runtime sample streams into a dashboard. You don't wire spans by hand, run a separate collector, design a schema or build dashboards.

**[Try the live demo →](https://kfiross.github.io/obzerver/)** No install, no sign-up: the dashboard and the server run in your browser on a day of generated telemetry.

**Free and Plus.** Obzerver is free for your team: the whole loop of seeing, understanding and fixing, AI included, with no limit on data. **Obzerver Plus** (a license and the `@obzerver/plus` package; Settings → Plus) adds what a company needs: months of history and trends, unlimited people and projects, enterprise sign-in and an audit log, tenant isolation, and Windows/IIS. Free has up to 10 accounts, 3 projects, 1 SLO and 1 status page per project and 30 days of history. Features marked ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) are Plus (since 0.28.1 their code is in the `@obzerver/plus` package). **[Free vs Plus →](docs/plus.md)**

**On your phone (0.28.3):** below 1024px the dashboard has a compact header, the sidebar as a drawer, and pages that fit the screen. ![On a phone](docs/screenshots/mobile.png)

Self-hosted Next.js connects with [`@obzerver/next`](docs/nextjs.md) (0.32.0). Apps in other languages (Python, .NET, Java, Go…) and Next.js on Vercel report through the official **OpenTelemetry** SDKs: see [Any language](#any-language-opentelemetry).

Obzerver is modelled on the product shape of [NestJS Observe](https://www.observe.nestjs.com/), adapted to plain Express 4/5 and Fastify 4/5 apps and fully self-hosted. It is an independent project, not affiliated with NestJS.

```
your Express / Fastify app ──@obzerver/node──▶  obzerver server  ──▶  dashboard · alerts · MCP
     (auto-instrumented)       gzip batches         (Node + SQLite)        (React, served by the server)
```

![Simple mode: is my app healthy?](docs/screenshots/simple-home.png)

The dashboard has two modes, switched from the top bar. **Simple** (the default) answers five questions in plain words: *Is my app healthy? What broke? What changed? What should I do?* and *Ask Obzeri*, with a short sidebar of Home, Alerts, Releases, Metrics, Logs and Settings. It's built for people who ship apps without an ops background. **Advanced** has every request, trace, query, release and runtime detail.

| | |
|---|---|
| ![Simple mode releases](docs/screenshots/simple-releases.png) | ![Simple mode alerts](docs/screenshots/simple-alerts.png) |
| ![Simple mode metrics](docs/screenshots/simple-metrics.png) | ![Simple mode logs](docs/screenshots/simple-logs.png) |
| ![Advanced overview](docs/screenshots/overview.png) | ![API keys](docs/screenshots/api-keys.png) |
| ![Requests with normal range, release markers and filters](docs/screenshots/requests.png) | ![Operation with its usual numbers](docs/screenshots/operation.png) |
| ![Distributed execution](docs/screenshots/execution-distributed.png) | ![Error with source](docs/screenshots/execution-error.png) |
| ![Ask Obzeri](docs/screenshots/ask-obzeri.png) | ![Secret leaks](docs/screenshots/secrets.png) |
| ![Releases with runtime comparison](docs/screenshots/releases.png) | ![Profiler](docs/screenshots/profiler.png) |
| ![Service map](docs/screenshots/service-map.png) | ![SLO with error budget burn-down](docs/screenshots/slo.png) |
| ![Integrations](docs/screenshots/integrations.png) | ![Public status page](docs/screenshots/status-page.png) |
| ![Usage in Observability Events](docs/screenshots/usage.png) | ![Ask Obzeri tokens and budgets](docs/screenshots/usage-ask-obzeri.png) |
| ![GraphQL operations under Requests](docs/screenshots/requests-graphql.png) | ![A GraphQL execution with resolver spans](docs/screenshots/execution-graphql.png) |
| ![Queries: Prisma calls, and SQL labelled with its ORM](docs/screenshots/queries.png) | ![A Prisma call in a loop, with the SQL it runs](docs/screenshots/query-prisma.png) |
| ![Who called a route: its tenants and users](docs/screenshots/who-called.png) | ![A route's Paths: product pages by id, one archived product taking 44% of the time](docs/screenshots/route-paths.png) |
| ![Errors: handled and unhandled over time, status-code filters and search](docs/screenshots/errors.png) | |
| ![Anomalies found without rules: each against its own hour and weekday](docs/screenshots/anomalies.png) | ![A route's 429s: who is rate-limited, and whether it looks like abuse](docs/screenshots/rate-limited.png) |
| ![Forecasts: what will run out and when, before it does, with how sure and the accuracy record (Plus)](docs/screenshots/forecasts.png) | ![A forecast up close: the trend it rests on, the line to the limit, why and what to do](docs/screenshots/forecast-card.png) |
| ![An incident investigation: the verdict, seven checks and the hypotheses, validated or ruled out](docs/screenshots/investigation.png) | ![An error: what stands out in its failing calls, and whether a release fixed it](docs/screenshots/error-stands-out.png) |
| ![SQL Server: who blocks whom right now, each session tied to its request](docs/screenshots/sqlserver.png) | ![SQL Server: what the server waits on, by kind and by wait type](docs/screenshots/sqlserver-waits.png) |
| ![An SLO on LLM calls: Claude answers that succeed and start within 1.5 s](docs/screenshots/slo-llm.png) | ![An LLM cost-spike alert: an hour against the twelve before it](docs/screenshots/alerts-llm.png) |
| ![Spend: LLM cost per tenant, user, route or job, against this month's budget](docs/screenshots/llm-spend.png) | ![Usage: LLM spend this month, the forecast, tenants and users against their budgets](docs/screenshots/usage-llm-spend.png) |
| ![LLM calls: cost by model over time, failures and 429s, every call with its request](docs/screenshots/llm-calls.png) | ![Models: calls, tokens, cache share, cost per call, latency and first token per model](docs/screenshots/llm-models.png) |
| ![An LLM call in the waterfall: the conversation, the tool it called, tokens, cost and time to first token](docs/screenshots/llm-call.png) | ![Billed vs estimated: the providers' bills next to Obzerver's estimate, per model, with the difference explained](docs/screenshots/llm-reconcile.png) |
| ![An agent run: the agent, its tool call with input and output, and its model calls under it](docs/screenshots/llm-agent-run.png) | ![Personal data scrubbed in the app: what was taken out of the conversation before sending](docs/screenshots/llm-scrubbed.png) |
| ![Connect an app: Node.js, Python, .NET, Java, Go, Next.js or any OpenTelemetry SDK, and the first data arriving](docs/screenshots/setup.png) | ![SQL Server: a deadlock, its pattern and fix, the lock graph, each side tied to its request](docs/screenshots/sqlserver-deadlock.png) |
| ![IIS (Plus): application pools with their state and what happened to them, sites and the request queue](docs/screenshots/iis.png) | ![IIS (Plus): why pools restarted, crashes with exit codes, and rapid-fail protection](docs/screenshots/iis-events.png) |
| ![Jira, connected (Plus): the project and issue type for new tickets, and status kept in step by polling](docs/screenshots/integrations-jira.png) | ![Without Plus, Azure DevOps and Jira are listed with a Plus tag and what they would do](docs/screenshots/integrations-plus-locked.png) |

*Screenshots are regenerated from the seeded demo for every release: `npm run build && npm run screenshots` (needs Playwright with Chromium).*

## What you get

| Area | What's captured / shown |
|---|---|
| **Simple mode** | A plain-language home for people who just want to know if their app is fine: a health verdict with four vitals (requests working, speed, traffic, server load, each next to what's usual for this time), **what broke** (secrets leaking into logs, apps that stopped reporting, crashes with how many users they hit, failing endpoints and jobs, SLOs missing their goal), **what changed** (deploys that made things better or worse, new kinds of errors, traffic and speed against usual) and **what to do**, most urgent first, with steps and a **Copy fix prompt** for Cursor, Claude Code or Copilot. Alerts become switches (*"Tell me when my app goes down"*) plus an email or Slack field. **Releases** shows each deploy as *Looks good / Made things worse / Behaves differently*, with a before/after table, the new errors it brought and what to do (roll back, fix, ship). Metrics, Logs and Settings are simplified the same way. Ask Obzeri answers in plain words here. Pick the default with `OBZERVER_DASHBOARD_MODE`. |
| **Projects** | Separate products, clients or teams in one server. Each project has its own apps, ingest keys, alerts, SLOs, issues, status pages, integrations and MCP token, stored in its own database file. Switch from the sidebar.<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: 3 projects; Plus: unlimited. |
| **Breadcrumbs** | Every detail page shows the path you took to it (*Requests › GET /orders/:id › NotFoundError › Trace*), and each crumb returns to that page with its tab, filters and time range. A menu item starts a new path; a page opened from a link starts from its section. |
| **Environments** | Apps report their environment (`OBZERVER_ENV` or `NODE_ENV`), and a picker next to the app picker narrows every view to one: overview, requests, jobs, traces, errors, logs, queries, profiler, metrics, service map, Simple mode and the assistant's tools (`environment` argument). The same app can report from several environments. Shown once apps report from more than one; the choice is part of the URL. Baselines (*usual*), long-term history, releases, alerts, SLOs and secret leaks still cover all of an app's environments, so with an environment picked the *vs usual* comparisons are hidden rather than mixed. |
| **Security** | No open dashboard by default (a password is generated and printed once). Keys and tokens are stored as hashes and shown once. **Ingest keys** can be limited to one environment, **read keys** give scripts and CI read-only API access to one project, and any key can expire, be rotated or revoked. Rate limits on password guesses, wrong keys and requests per key. |
| **Requests** | Every HTTP route by **route template** (`GET /orders/:id`); a request no route matched is `(unmatched)`, while a 404 the app answers itself from a middleware mounted on a path (tRPC's Express adapter, a CMS) keeps its path (0.32.3), **429s** called out per route and in a *Rate limited* card (over time with releases, who is limited, and whether it looks like a few heavy callers or a limit too tight), throughput by status, avg/p50/p95/p99, failure rate (5xx only), latency histogram, release markers on charts. Analytics → Operation → Execution drill-down. A route's page has tabs (0.32.6): **Overview** (the charts, where the time goes, errors), **Executions**, **Who called**, and **Paths**: the real requests behind the route, by the value of each param (`/products/[id]` by `id`; `/orgs/:org/projects/:id` by `org` and by `id`) or by path on a catch-all, with calls, p95, failures, time in the database and, on Next.js, the page cache. One value that takes far more of the time or the failures than its share of the calls is called out ("one id stands out: `329` is 4% of the calls but 44% of the time"), and Overview points to it. [docs/paths.md](docs/paths.md) |
| **OpenTelemetry** | Apps instrumented with the official OpenTelemetry SDKs (any language, Next.js included) report over OTLP/HTTP (`/v1/traces`, `/v1/logs`, `/v1/metrics`), as protobuf or JSON. Requests, jobs, queries, outbound calls, errors, logs and custom metrics are shown like Node SDK apps, with their framework (FastAPI, Next.js, ASP.NET Core…). SQL from these SDKs has its values taken out on the server (T-SQL included). .NET apps get the Runtime page too, with the thread pool in place of the event loop. |
| **GraphQL** | A second tab under Requests. Each GraphQL request is named after its **operation** (`QUERY GetOrders`, `MUTATION PlaceOrder`; anonymous ones by their root fields) instead of `POST /graphql`, with a span for the operation and one per resolver, nested by field, so a field resolver that runs once per item shows up as `Order.items ×19`. A resolver that throws **fails the request even though HTTP says 200**; client errors (bad input, unauthenticated, not found) are recorded as handled. Works with Apollo Server, Mercurius, graphql-yoga and graphql-http, with no setup. |
| **gRPC** | A third tab under Requests. Every method an app serves with `@grpc/grpc-js` is a request named `GRPC package.Service/Method`, in all four call styles (unary, server, client and bidirectional streaming), with the **gRPC status code** by name and messages counted each way. Codes like `NOT_FOUND`, `INVALID_ARGUMENT` and `ALREADY_EXISTS` are rejections; `UNAVAILABLE`, `INTERNAL`, `DEADLINE_EXCEEDED` and the like are failures (the HTTP equivalents gRPC's gateway uses). Outbound gRPC calls are traced like outbound HTTP, with the trace carried in the call's metadata, so a call between two apps is one trace. The client's own interceptors keep working. OpenTelemetry gRPC spans land in the same tab. |
| **Tracing** | Waterfall of middleware, handlers, instrumented class methods, database calls (Prisma, `pg`, postgres.js, `mysql2`, **SQL Server** (`mssql`, `tedious`), SQLite, Turso, Neon, PlanetScale, MongoDB, `ioredis`), and outbound `http`/`https`/`fetch` calls. Shows **own time vs total time** and collapses repeated spans (N+1). **Distributed tracing** via W3C `traceparent`, merged across services into one waterfall. |
| **Anomalies** | Found **without rules**. Each minute, the last 15 minutes of every route, job, SQL statement and connection pool are compared with what is normal for them **at this hour on this weekday** (median ± 3 MADs over past weeks, past days on a new install). Latency is judged against hours of **similar traffic**, so a slow peak hour is normal. Signals: slower, more failures, traffic up or down, **429s**, **query regressions**, **connection-pool waits**, and each app's CPU, event loop and memory. An anomaly opens after 3 minutes and closes after 5 normal ones. Anomalies that **start together** and are tied (the same app, a route running the query that regressed or waiting on the saturated pool, an app calling another) are **grouped**, with what started first and a timeline; app **CPU, event loop delay and memory** are watched too, and an alert goes out once per group. **Investigate** opens the group's **incident investigation** (0.26.0): six checks computed from the data (what is unusual, the last release, failing vs OK calls, the database, outbound services, the suspect line of your code), hypotheses each **validated, ruled out or inconclusive**, and one sentence with the most likely cause; [docs/investigation.md](docs/investigation.md). Under it, the evidence: what got slower per request (each step's time before vs during), **what stands out** in the slow or failing calls (a release, instance, environment, tenant, user or route), the releases around it, new errors and requests to open, as numbered facts that **Ask Obzeri** explains, citing them. Detection and investigation stay apart: an anomaly says *what* is unusual, its evidence points to *why*. On its own page, above the route or query it concerns, on the Overview, and in **plain words with what to do** in Simple mode; an *Anomalies* alert rule (in-app by default) notifies Slack, email or a webhook. |
| **Forecasts** | What will break **before it does** (0.30.0): an instance **running out of memory** (toward its heap or container limit, read from the floor under garbage collection's sawtooth), a **connection pool** whose waits grow toward a second, an **SLO's error budget** running out at the current burn, and an app's busiest hours approaching **90% CPU** day after day, a **job queue** falling behind (0.30.3), a **.NET thread pool** heading for starvation, an **error** that keeps growing, Obzerver's own **disk** filling up (0.30.4), and (Plus) **LLM spend** passing this month's budget. Each says **when**, **how sure** (likely or possible) and **why** (the trend it rests on), and when there is too little data it says so instead of guessing. Under **Anomalies → Forming**, as a heads-up in Simple mode, in Ask Obzeri and MCP (`list_forecasts`), and a *Forecasts* alert once one is likely and due within a day. Each ends as *came true*, *went away* or *dismissed*. **Investigate a forecast before it happens** (0.31.4): the card shows the likely cause (*"shop:1 keeps memory each time GET /search runs, since 2.0.0"*), with **Fix with AI** when it points at a route or a job.<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: the last 7 days of ended ones; Plus: **how accurate forecasts are** (came true vs false alarms, how far ahead, per kind) and 90 days. [docs/forecasts.md](docs/forecasts.md) |
| **Errors** | Unhandled vs handled (a 4xx from your code is your API working) on a chart with the error rate and its change since the last period, filters by status code (400 … 429, 5xx) and search; grouped into defects by class and stack shape, **failing source lines inline**, first/last seen, the release that introduced it, affected users, resolve/ignore/reopen. **What stands out**: the failing calls compared with the completed calls of the same routes, by release, instance, environment, tenant, user and route, with what was checked and didn't stand out. **Did a release fix this?**: each later release judged on its own requests to the routes the error failed on (*Fixed*, *Rarer*, *Still happening*, *Too early to tell*), shown on the error, as a tag in the list and as a badge in Simple mode. |
| **Logs** | `console`, pino, Winston and `obzerver.log()`, with no setup, each tied to the trace that wrote it. Shown on the execution timeline, with search, level filters and live tail. |
| **Jobs** | **Automatic** for BullMQ workers, `node-cron` and `cron` (no code changes): every run is a job with its own trace, failures, queue wait and attempt number. Anything else: wrap it once with `obzerver.job()`. |
| **Services** | Own time and total time per service class method, route handler and middleware, plus share of total own time. Classes exported from `*.service.ts` / `*.repository.ts` files are picked up **automatically** (`autoInstrument`); any other class takes one `instrument(MyClass)`. |
| **Queries** | Statements with values stripped in-process, calls per request, p95, N+1 suspects, **cache hit ratio** (Redis reads from the SDK, Hazelcast and other caches over OpenTelemetry; 0.25.3), outbound hosts. **Databases**: each database server the apps talk to with its version (PostgreSQL 16.4, MariaDB 10.11.6, SQL Server 16.0.4135), as the drivers learn it while connecting, and when it was upgraded; an upgrade around an anomaly is part of its evidence. **Connection pools**: calls that waited for a free database connection (pg `Pool` and what runs on it, mysql2 pools, `mssql`'s `ConnectionPool`, MongoDB, and .NET apps over OpenTelemetry: pool timeouts, and every wait with a small interceptor), the share of requests that waited, the longest queue and the routes that waited most; waits also show in each trace. Each query and each outbound host has its own page: calls, failures, p50/p95/p99 over time, the requests and jobs that call it (with how much of their time it takes) and the slowest calls, each opening its trace. Outbound calls are grouped by endpoint (`/v1/payment_intents/:id/confirm`), with 4xx and 429 kept apart from failures. **MongoDB** too, with the official driver and Mongoose and no setup: each command is named like `find orders`, its statement is the command's shape with values as `?` (`orders.find({ status: ?, total: { $gt: ? } }).sort({ createdAt: -1 })`, pipelines stage by stage), with documents returned and duplicate keys as failures. **Prisma** with no setup, any version: each Prisma call is a query named like `User.findMany`, with the SQL it ran listed on its page (`include` runs a second query; you see both, with their share of the time), and Prisma's errors read as `P2002 Unique constraint failed on the fields: (`email`)`. **Drizzle**, Knex, Kysely, TypeORM, Sequelize and MikroORM queries are the drivers' queries, labelled with the ORM that sent them (`Drizzle · SQLite`). Failures are grouped by message and named (deadlock, timeout, unique violation including E11000 and P2002, not found, connection…), queries show rows per call, N+1 loops are called out with how to batch them, and Requests shows each route's share of time in the database. |
| **LLM calls** | Every call to **OpenAI, Anthropic, Google Gemini** and the **Vercel AI SDK** (and anything OpenAI-compatible: Azure OpenAI, Groq, Mistral, OpenRouter, Ollama…) is caught by the **`@obzerver/plugin-llm`** plugin (`npm i @obzerver/plugin-llm`, nothing else to set up), streamed or not: an **LLM span in the waterfall** with the conversation (system, user, assistant and tool messages), the tools it called and their arguments, the settings, input/cached/output tokens, **cost**, latency and **time to first token**. A request's page adds up what it spent on LLM calls. The **LLM calls** page (Calls, Models and Spend tabs) shows cost over time by model, failures and 429s, every call one click from its request, and **who spends**: tenants, users, routes and jobs. **Budgets** on the Usage page (monthly, per tenant, per user) email when crossed. Settings holds prices and **what is kept of conversations** (all, failed calls only, none). Secrets sent to an LLM are reported as leaks. Usage is recorded for every call, even unsampled ones. Prices are built in (Anthropic, OpenAI, Google, as of 2026-12-06) and can be overridden. **Real costs (0.24.1):** connect an Anthropic or OpenAI admin key and totals, budgets and who spends use **what the provider billed**, with a Billed vs estimated card that explains the difference (other tiers, web search, another app on the key). Secrets in prompts and responses are masked before they leave your process; content capture can be turned off. Other languages send OpenTelemetry's `gen_ai.*` spans. **Alerts** on cost spikes, failures, provider 429s and slow first tokens, and **LLM SLOs**. **0.25.1:** personal data (emails, phone numbers, cards, IBANs, SSNs, IPs) is **scrubbed in the app** before anything is sent; **AWS Bedrock** is recorded; and **agent frameworks** (OpenAI Agents SDK, LangChain.js, Mastra) show their agent runs, tool calls and handoffs as spans with the model calls under them. LLM calls (and SQL Server) appear in the sidebar once a project uses them. See [docs/llm.md](docs/llm.md).<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Provider billing sync and budgets are Plus; tracing every call with its cost, and alerts on it, stay free. |
| **SQL Server** | A collector that reads SQL Server's own DMVs with a read-only login (`VIEW SERVER STATE`, nothing else), every 15 s: **who blocks whom right now** (each head blocker and the sessions waiting on it, with wait type, wait time, statement, host and program; an idle head with a transaction left open is called out), **blocking history** (each episode: how long, how many sessions it held up, the longest wait, and the chain at its worst), **deadlocks** from SQL Server's own `system_health` reports (grouped by statements, a lock graph, each side's locks and request, the victim's request linked to its error 1205, the pattern and what fixes it, the .xdl for SSMS) and **wait stats** as deltas (locks, disk I/O, CPU, memory, latches, network, parallelism; signal waits as CPU pressure; idle waits left out; each type explained and compared with the time before). Every session leads to the **request that sent its statement**: the Node SDK puts the session ID (SPID) on each `tedious` query span, .NET apps add it in one line, and a request's page says when its query was blocked. Added in the dashboard or with `OBZERVER_MSSQL`. See [docs/sqlserver.md](docs/sqlserver.md).<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) The collector is Plus; Free keeps the queries from your traces. |
| **Users** | Per-user failure rate, how often they were rate-limited (also per tenant), last seen, activity replay grouped into sessions (all of a user's sessions on their own page), common paths, roll-up by tenant: the one your app sets, or the email domain when it sets none. Each tenant has a page: requests, failure rate and p95 against the previous period and all tenants, active users, errors and open incidents, requests over time, its operations, users and errors, and its latest activity (newest requests with their users, one click from all its traces). **See the dashboard as one tenant or one user:** pick a tenant in the top bar (or from its page, or a user from theirs) and every page counts only their requests and what those requests did: routes, queries, outbound calls, errors, logs, the service map. Every route, query and outbound host has a **Who called** card: its tenants and users with their calls, failures and p95.<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Filtering by tenant stays free; tenant pages and tenant isolation are Plus. |
| **IIS** ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) | Windows servers running IIS (0.29.1), from the OpenTelemetry Collector on each one: every **application pool**'s state and uptime, **why it restarted** (recycles by reason, crashes with their exit code, hangs, idle shutdowns, **rapid-fail protection**), each site's requests, rejections and **request queue**, and the requests **HTTP.sys refused** before any app saw them (`503 QueueFull`, `503 AppOffline`…). See [docs/iis.md](docs/iis.md). |
| **Profiler** | Per app (all instances or one): **Memory** (heap used, heap total, RSS, with GC pauses underneath), **Memory utilization** (against the tighter of the V8 heap limit and the container's memory limit), **CPU utilization** (against the container's CPU quota or the cores), **CPU time** split into user and system, and **event loop** delay and utilization. Release deploys are marked on every chart. Each card shows the change since the previous period. Click a point to rank the operations running at that moment by deviation from their baseline, or shift+click to pin it and compare.<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: the last 24 hours. Plus: 30–90 days, comparing releases, always-on on every server. |
| **Custom metrics** | Counters, gauges and summaries with labels. **KPIs** view: a card per metric with its value (counter: in the window and all time; gauge: the latest reading; summary: the average) and a sparkline; a card opens it in the **List** view, with its chart and series. |
| **Releases** | Each `serviceVersion` compared with the previous one. Verdict is **Regression / Changed / Clean / Not enough data**, with evidence (new error groups, routes that went quiet, latency, **memory leaks**: heap growing MB/hour since the release, memory, CPU and event-loop shifts) and **what changed in the code** (queries/methods/hosts that are new, gone, more frequent or slower). |
| **Service map** | Applications, queues, databases and external hosts drawn from real traffic. Line weight shows volume; edges turn red above 1% and 5% errors. |
| **Alerts** | Request error rate, p95/avg latency, throughput, **429s (share of requests, or users limited)**, **LLM cost spikes, LLM failures, provider 429s and slow first tokens**, job failure rate and queue wait, telemetry/job silence, log patterns, new error groups, event loop, memory, CPU and custom metrics. Each rule uses a fixed threshold **or anomaly detection**, and an *Anomalies* rule fires when an anomaly opens (and when it's over). Notifications go to in-app, Slack, a webhook or **email (SMTP)**, with mute schedules, an option to auto-open issues, and a history with per-channel delivery. Starter rules are created on first run. |
| **SLOs** | Availability or latency objectives per app, route or job (or **LLM calls**, per model: answers that succeed and start within a time) over a 1–90 day window: SLI, **error budget remaining**, budget burn-down, and **multiwindow burn-rate alerts** (fast 14.4× over 1h & 5m, slow 6× over 6h & 30m) created for you.<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: 1 SLO; Plus: unlimited. |
| **Status pages** | **Public status pages** at `/status/<slug>` (HTML) and `/api/public/status/<slug>` (JSON), with components mapped to apps/routes, live status, 90-day uptime bars and **incidents** with updates. Incidents can be posted by hand or **opened and resolved automatically** from failure rates. Internal service and route names are never exposed.<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: 1 page with *Powered by Obzerver*; Plus: unlimited, no branding. |
| **Issues** | Create an issue from an error, an execution or an alert. Each has an incident record and a **"Did a release fix this?"** check. Resolved issues go to *Verifying*, then close or reopen on their own. |
| **Issue trackers** | Turn an issue into a **GitHub issue, Linear ticket, ClickUp task or Trello card** carrying the error, stack, affected users, release and a link back. Alert-opened issues can get one automatically. The two stay in step: closing the ticket starts verification here, verification posts **"Verified fixed"** on the ticket or **reopens it** with the evidence, and resolving here closes the ticket. Status syncs by polling (works behind a firewall), plus signed webhooks for GitHub and Linear. **Jira** and **Azure DevOps** (0.29.0) work the same way, through their own workflows and states.<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: create a ticket in one click (GitHub, Linear, ClickUp, Trello); Plus: two-way sync, Jira and Azure DevOps (shown locked in Free). |
| **Agent hand-off** | **Copy agent prompt** on failed or slow executions gives a markdown brief with the error, source lines, top spans by self time and logs. |
| **Ask Obzeri** | A chat panel in the dashboard (**Ask Obzeri** in the top bar, ⌘I). Ask in plain language, in any language: *"Which endpoint spends the most time in the database?"*, *"Did the Redis timeouts cause the checkout errors?"*. The model answers only by calling the same read-only tools as the MCP server, and every answer shows its **data sources, time range, evidence, links to traces and executions, and a confidence level**, all checked by the server before you see them. Anthropic, Google Gemini or any OpenAI-compatible endpoint (including a local model). |
| **History & baselines** | Every hour, raw telemetry is rolled up into compact summaries kept for **13 months** (raw data is kept for days). From them Obzerver knows **what is normal for each route, job, database and host at this hour of the week**: charts show the normal range, routes and executions say "usually 180 ms at this hour", anomaly alerts stop firing on the daily 09:00 rush, and the assistant and MCP clients get `get_baseline` and `get_history` ("which version was most stable this month?").<br>![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: 30 days of history; Plus: 90–365 days. |
| **Secret leaks** | When a password, token, API key, private key or card number reaches a log line or an error message (or, since 0.23.2, is sent to an LLM in a prompt), it is **redacted before it leaves your process** (and again on the server, as a safety net). Obzerver then raises a **critical alert and issue** naming the place in your code: service, route or job, and logger. The value is never stored. |
| **Usage & plans** | Metered in **Observability Events**, the same way as NestJS Observe: one per request, job run, error, log entry or own-code span; database and outbound-HTTP spans don't count. A **Usage** page shows the month against the plan's allowance, by day, project and app, with a projection. Plans (Self-hosted, Free, Pro, Scale, Enterprise) set the allowance, the retention window and which features are on, and what happens past the allowance: Free reduces detail in stages and then refuses, paid plans run overage within **spend controls** (spike protection, a monthly overage budget, pause/resume). Up to five **quota-notification thresholds** email you. The default plan, Self-hosted, limits nothing. |
| **MCP server** | Read-only, 44 tools with Plus (`get_health`, `get_usage`, `get_overview`, `llm_usage`, `list_secret_leaks`, `get_baseline`, `get_history`, `list_databases`, `sqlserver_blocking`, `sqlserver_deadlocks`, `sqlserver_waits`, `iis`, `list_anomalies`, `list_forecasts`, `get_forecast_investigation`, `get_investigation`, `investigate_anomaly`, `what_stands_out`, `did_release_fix`, `list_operations`, `get_execution`, `get_trace`, `list_error_groups`, `get_release_verdict`, `verify_fix`, `list_slos`, `get_status_pages`, …) so Claude Code, Cursor and similar clients can query your telemetry. |

## Quick start

Requires **Node.js 22.18+**, which runs TypeScript files directly and ships `node:sqlite`, so there are no native modules. Everything in this repo is TypeScript; `npm run build` compiles the packages to `dist/`.

```bash
npm install           # also builds the SDK, so the server type-checks right away
npm run build          # SDK + server to dist/, dashboard to packages/server/public
npm start              # http://localhost:4319, prints your ingest key (once) and, unless HOST is localhost, a dashboard password
```

To explore without an app, load 24 hours of realistic demo data:

```bash
npm run seed           # or: npm start -- --seed
```

### Connect an app with your coding agent

On **Connect an app**, pick the language and framework and press **Copy prompt for AI**. Paste it into Claude Code, Cursor, Copilot or any coding agent, in your app's repository: it has the steps for that stack, your server's address, and the rules (configuration where the project keeps it, the key never committed, the app's own code left alone). A key created on that page goes in the prompt; an existing one can't be shown, so the agent is told to ask you for it rather than make one up.

### Connect an app in one command

In your app's folder:

```bash
npx @obzerver/node init --key obz_live_…          # --url https://obzerver.example.com if it isn't on localhost:4319
```

It installs `@obzerver/node` with your package manager (npm, pnpm, yarn or bun, from the lockfile), adds `import '@obzerver/node/register'` as the first line of your entry file (found from `main`, the `start`/`dev` script or the usual names; `dist/server.js` maps back to `src/server.ts`; `require()` for CommonJS), writes `OBZERVER_ENDPOINT`, `OBZERVER_SERVICE` and `OBZERVER_KEY` to `.env` (never overwriting a value already there) and makes sure `.env` is git-ignored. Run it again and nothing changes. `--dry-run` shows the plan, `--entry` picks the file, `--service` names the app, `--no-install` skips the install.

`@obzerver/node/register` reads the `OBZERVER_*` settings from `.env` in the working directory for any the environment doesn't set, so the app needs no dotenv ordering. It reads only `OBZERVER_*` lines.

### Connect an Express app (TypeScript)

```ts
// instrument.ts: preloaded so the SDK starts before express/pg/ioredis are imported
import { init } from '@obzerver/node';
import type { Request } from 'express';

init({
  serviceId: 'shop-api',                     // or OBZERVER_SERVICE
  // serviceVersion is inferred: OBZERVER_VERSION, CI commit, .git, …
  http: {
    getUserId: (req: Request & { user?: { id: string } }) => req.user?.id,
    getTenantId: (req: Request & { user?: { orgId: string } }) => req.user?.orgId, // optional
  },
});
```

```bash
OBZERVER_KEY=obz_live_… OBZERVER_ENDPOINT=http://localhost:4319 node --import ./instrument.ts server.ts
```

Your `server.ts` stays unchanged. Use `import { instrument, metrics, job, span } from '@obzerver/node'` where you want class-level spans, metrics or jobs.

### Connect a Fastify app

```ts
import Fastify from 'fastify';

const app = Fastify({ logger: true }); // its logs are forwarded too, with the request they belong to
// Instances are detected automatically through diagnostics_channel.
// Explicit form if you prefer: await app.register(fastify) with `import { fastify } from '@obzerver/node'`
```

### Connect a Next.js app (0.32.0)

Self-hosted Next.js (`next start`, standalone, Docker) with [`@obzerver/next`](docs/nextjs.md): pages and route handlers by their route (`GET /orders/[id]`), server actions by name (`ACTION createOrder`) in their own tab, middleware as a step, and errors with the line in your source. Inside each page (0.32.2): middleware, render and data as separate times, Next.js's data cache, page cache (ISR), `unstable_cache` and `'use cache'` hit or miss, and pages regenerated in the background as jobs.

```bash
npm i @obzerver/node @obzerver/next
```

```ts
// instrumentation.ts (project root, or src/)
export { register, onRequestError } from '@obzerver/next';

// next.config.ts
import { withObzerver } from '@obzerver/next';
export default withObzerver({ /* your config */ });
```

With `OBZERVER_KEY`, `OBZERVER_ENDPOINT` and `OBZERVER_SERVICE` in the server's environment (never `NEXT_PUBLIC_`). The full guide, with users and tenants, an existing `register()` and standalone builds: [docs/nextjs.md](docs/nextjs.md). Apps hosted on Vercel use the OpenTelemetry route below.

### Zero code

```bash
OBZERVER_KEY=… OBZERVER_ENDPOINT=… OBZERVER_SERVICE=api node --import @obzerver/node/register server.ts   # or put them in .env
node -r @obzerver/node/register dist/server.js      # compiled / CommonJS apps
```

### Any language: OpenTelemetry

Apps that aren't Node (Python, .NET, Java, Go, Ruby…), and Next.js apps hosted on Vercel, can report with the official OpenTelemetry SDKs. Obzerver takes their traces, logs and metrics over OTLP/HTTP on `/v1/traces`, `/v1/logs` and `/v1/metrics`, as protobuf (the SDKs' default) or JSON, gzipped or not. Point the exporter at Obzerver with an ingest key:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://obzerver.example.com
OTEL_EXPORTER_OTLP_HEADERS=x-obzerver-key=obz_live_…
OTEL_SERVICE_NAME=checkout
OTEL_RESOURCE_ATTRIBUTES=service.version=1.4.2,deployment.environment.name=production
```

**Python (FastAPI, Flask, Django):** no code changes.

```bash
pip install opentelemetry-distro opentelemetry-exporter-otlp
opentelemetry-bootstrap -a install
opentelemetry-instrument uvicorn main:app
```

**Next.js on Vercel:** an `instrumentation.ts` in the project root, plus the variables above. Self-hosted Next.js gets more with [`@obzerver/next`](docs/nextjs.md).

```ts
import { registerOTel } from '@vercel/otel';
export function register() { registerOTel({ serviceName: 'storefront' }); }
```


**.NET (ASP.NET Core):** five NuGet packages and a few lines in `Program.cs`; the full guide is [docs/dotnet.md](docs/dotnet.md).

```bash
dotnet add package OpenTelemetry.Extensions.Hosting
dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol
dotnet add package OpenTelemetry.Instrumentation.AspNetCore
dotnet add package OpenTelemetry.Instrumentation.Http
dotnet add package OpenTelemetry.Instrumentation.SqlClient
```

```csharp
builder.Services.AddOpenTelemetry()
    .WithTracing(t => t.AddAspNetCoreInstrumentation().AddHttpClientInstrumentation()
        .AddSqlClientInstrumentation().AddOtlpExporter())
    .WithMetrics(m => m.AddMeter("System.Runtime").AddMeter("Shop").AddOtlpExporter());
builder.Logging.AddOpenTelemetry(l => { l.IncludeFormattedMessage = true; l.AddOtlpExporter(); });
```

Set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` with the variables above (the .NET exporter defaults to gRPC).

**Java, Go and others:** set up OpenTelemetry with its OTLP/HTTP exporter, as each language's OpenTelemetry docs describe, and use the same variables.

**How spans map to the dashboard:**
- **Requests and jobs:** each request (SERVER span) is a request execution, named by its route (`http.route`). Each message handled (CONSUMER span) is a job run.
- **Connection pools:** a span named `connection wait` (or with `obzerver.span.kind` = `pool`) is a wait for a pooled connection, of the database in `db.system.name`; a pool that ran out (SqlClient's `Timeout expired… obtaining a connection from the pool`, Npgsql's `connection pool has been exhausted`) is a failed wait. For .NET, see [Connection-pool waits](docs/dotnet.md#connection-pool-waits).
- **Inside a request:** spans with `db.*` are queries, CLIENT spans with `http.*` or `url.*` are outbound calls, and the rest are methods.
- **Queries:** the statement's values are taken out on the server (strings, `N'…'`, numbers, `@p0`/`$1` parameters, `IN` lists and multi-row `VALUES`), and the query is named by verb and table (`SELECT Orders`) like the Node SDK's. `db.system` `microsoft.sql_server` is shown as SQL Server; a failed SQL Server query with only an error number gets its meaning (`1205` deadlock, `2627` duplicate key, `-2` timeout…).
- **Errors:** `exception` events become errors, grouped by class and in-app frames. Python, .NET, Java and Node stack traces are read.
- **Users and tenants:** `enduser.id` (or `user.id`) on the request's span is its user. `tenant.id` is its tenant, on that span or any span of the request (for example the one active in your auth middleware).
- **App details:** the resource gives the app's name, version, environment and instance, and the instrumentation in use gives its framework (FastAPI, Next.js, ASP.NET Core…).

**Grouping a request's spans:** exporters send spans as they end, several exports at a time, so a request's spans can arrive just before or just after the request's own span. A request is written 2 s after its span arrives, together with every span of its trace that has arrived by then. Spans that never find their request are dropped after a minute. `/healthz` counts them under `otlp` and names the last few.

- **Logs:** each log record is a log line of its app, with its level from the severity, its logger from the scope (the .NET category, the Python logger name) and its trace, so it shows under its request. Message templates are filled in (`Order {OrderId} placed` with `OrderId=42` reads `Order 42 placed`) and the values are kept as fields. Secret scanning runs on them like on Node logs.
- **Metrics:** the app's own counters, histograms and gauges are custom metrics (a histogram as count, sum, min and max; an UpDownCounter as a gauge that adds up across instances). Cumulative series are turned into what happened in each interval. HTTP, database, RPC and runtime metrics from instrumentation libraries are left out, since traces already say this.
- **.NET runtime:** the `System.Runtime` meter (.NET 9+, or `OpenTelemetry.Instrumentation.Runtime` before that) fills the Runtime page: CPU, working set, GC heap, collections and pause time, and the **thread pool** (queued work items and threads) in place of Node's event loop. A queue that stays above zero means requests wait for a thread, the usual sign of blocking calls.

**Not available for these apps (the Node SDK has them):** the CPU profiler, and runtime views for languages other than .NET.

**Tested with:** the Node SDK (Express, protobuf and JSON) in the test suite; FastAPI with `opentelemetry-instrument` (Python 1.45) and Next.js 16 with `@vercel/otel`, both by hand.

### Full demo (two services, Postgres, Redis, traffic)

```bash
npm run build
DATABASE_URL=postgres://postgres@localhost:5432/postgres REDIS_URL=redis://localhost:6379 npm run demo
```

This starts the collector and both example services, then generates traffic:
- `examples/express-shop`: Express 5 + pg + ioredis, using `instrument.ts`, with deliberate bugs, an N+1 query, jobs and metrics.
- `examples/fastify-billing`: Fastify 5 + pg, zero-code via `--import`.

Checkout calls billing, so you get distributed traces.

### Docker

The server ships as one image (collector, API, dashboard, alerts, MCP) for `linux/amd64` and `linux/arm64`. It is published to **`ghcr.io/obzerver-io/obzerver`** on every release, tagged with the exact version (`0.27.0`), the minor line (`0.27`, which follows fixes) and `latest`. Pre-releases (such as `0.16.0-alpha02`) get only their exact tag, so the minor line and `latest` stay on the last stable release.

```bash
docker run -d --name obzerver -p 4319:4319 -v obzerver-data:/data \
  -e OBZERVER_PASSWORD=change-me \
  ghcr.io/obzerver-io/obzerver:latest
```

Without `OBZERVER_PASSWORD` the container doesn't start open: it generates a dashboard password and prints it, with your first ingest key, in `docker logs obzerver`. Both are shown once. The first person to open the dashboard uses it to create the **owner account** (0.27.0); from then on everyone signs in with their own account. Locked out: `docker exec obzerver node dist/cli.js users reset <email>` prints a link to set a new password.

Or with compose, without cloning anything (settings via env or a `.env` file next to it):

```bash
curl -O https://raw.githubusercontent.com/Obzerver-io/obzerver/main/docker-compose.yml
OBZERVER_PASSWORD=change-me docker compose up -d
```

- **Updating:** `docker compose pull && docker compose up -d`. Data stays in the `obzerver-data` volume.
- **Pinning a version:** `OBZERVER_VERSION=0.27.0`.
- **Building from a checkout:** `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

**Running it for real:**
- **One container per data volume.** The database is SQLite.
- **Back up the volume.** Nothing does this for you.
- **TLS:** put a reverse proxy (Caddy, nginx, Traefik) in front for HTTPS, and set `OBZERVER_PUBLIC_URL` so alert links point at it.
- **Windows and IIS:** the server runs as a Windows service with IIS in front (URL Rewrite and ARR), with a ready `web.config` and service file: [docs/windows.md](docs/windows.md).

Your apps keep using the npm SDK and point at the container: `OBZERVER_ENDPOINT=http://<host>:4319`, or `http://obzerver:4319` from containers on the same network.

**Full demo in one command**: Obzerver, the Express shop, the Fastify billing service, Postgres, Redis and a traffic generator:

```bash
docker compose -f docker-compose.demo.yml up --build
# open http://localhost:4319 (password: demo)
docker compose -f docker-compose.demo.yml down -v   # remove it again
```

What the image does:
- Data is in `/data/obzerver.db` (SQLite). Mount a volume there, or every restart starts empty.
- **Run exactly one container per volume.** SQLite allows a single writer, so don't scale it to replicas.
- Only what it runs (0.31.6): Node.js, the server and its production dependencies, on Alpine with its latest fixes. npm, npx, yarn and corepack are removed, since the server never calls them; for commands inside the container use `node dist/cli.js …`.
- Runs as the non-root `node` user; `GET /healthz` backs the built-in `HEALTHCHECK` (and works as a Kubernetes probe, without the dashboard password).
- Stops cleanly on `SIGTERM` (`docker stop`).
- Image tags: `0.3.2` (exact), `0.3` (latest patch), `latest`.
- Empty env vars count as unset, so compose's `${VAR:-}` and Kubernetes manifests with blank values get the defaults.

## SDK reference (`@obzerver/node`)

| Option | Default | |
|---|---|---|
| `appKey` | `OBZERVER_KEY` | Ingest key from **Connect an app** (or **Settings → Keys**) |
| `endpoint` | `OBZERVER_ENDPOINT` or `http://localhost:4319` | Collector URL |
| `serviceId` | `OBZERVER_SERVICE` or package name | |
| `environment` | `OBZERVER_ENV`, else `NODE_ENV`, else `development` | Which environment the app runs in (`production`, `staging`…). The dashboard filters every view by it, and an ingest key can be limited to one |
| `serviceVersion` | inferred | Tags every request with its release (≤ 50 characters). When unset, the first of: `OBZERVER_VERSION`, a CI/platform commit (`GITHUB_SHA`, `CI_COMMIT_SHA`, `VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `RAILWAY_GIT_COMMIT_SHA`, `SOURCE_VERSION`, …), the commit checked out in `.git` (no git binary needed), a container revision (`K_REVISION`, `CONTAINER_APP_REVISION`), then `version` in package.json. Commit SHAs are shortened to 12 characters. `false` reports none |
| `autoInstrument` | `['**/*.service.{ts,js,…}', '**/*.repository.{ts,js,…}']` | Globs (relative to the working directory) whose exported classes are timed method by method in **Services**, with no code. Works for `import` (Node 22.15+) and `require`. `node_modules` never matches. `false` turns it off. Env: `OBZERVER_AUTO_INSTRUMENT` (comma-separated globs, or `false`) |
| `tracesSampleRate` | `1` | Share of executions that keep full spans, chosen up front. Counts are always exact. With tail sampling, the runs worth looking at are kept whatever this says. Env: `OBZERVER_SAMPLE_RATE` |
| `tailSampling` | on | Decided when a run ends: every **failed** run and every run that recorded an error, requests slower than `slowMs` (default `http.capture.slowerThanMs`, 2000), jobs slower than `slowJobMs` (30000), runs whose LLM calls used `expensiveTokens` tokens or more (50000), and runs your `keep(run)` returns true for, keep their spans; the rest are kept at `tracesSampleRate`. The request's page says why it was kept (*kept: slow*). `false`: only the sampled ones (and failures). Env: `OBZERVER_TAIL_SAMPLING=off` |
| `tracePreflights` | `false` | Record OPTIONS requests (CORS preflights). Off by default so they don't flood Requests or skew latency. Env: `OBZERVER_TRACE_PREFLIGHTS=true` |
| `flushInterval` | `5000` | ms between batches (gzip) |
| `runtimeMetricsInterval` | `15000` | ms between runtime samples |
| `forwardLogs` | `true` | Forward logs: `console`, pino and Winston. Only the lines a logger prints are sent (a Winston `debug` line below the logger's level isn't). pino lines written inside a request also get a `traceId` field in your own output. Fastify's per-request lines ("incoming request", "request completed") aren't sent, since the request is traced. Winston's `http`, `verbose`, `silly` and syslog levels map to the standard ones |
| `spanCollapse` | `{ threshold: 20, keepSlowest: 3 }` | Siblings with the same name repeated more than `threshold` times (an N+1 loop, a bulk insert) become one span with a count and the total time, keeping the slowest `keepSlowest` and every failed one. Their children collapse too. `false` keeps every span |
| `maxSpans` | `10000` | Spans recorded per request or job (minimum 100). Past it, spans are counted, not kept, and the request's page says how many were left out. At most 2000 are sent after collapsing |
| `skipSpans` | none | HTTP requests whose spans aren't sent: a list of status codes (`[404, 410]`) or `({ method, route, status, durationMs }) => boolean`. The request is still counted, timed and failed as usual; its page says the spans were left out |
| `sourceContext` | `{ linesOfContext: 5, maxFrames: 5 }` | Source lines on in-app frames |
| `redaction` | on | Built-in key and pattern redaction, and personal data (0.25.4: `pii`, `pseudonymize`, and per-signal `logs`/`traces`/`sql`/`llm` rules; `OBZERVER_REDACT_PII=off`; see [docs/redaction.md](docs/redaction.md)) (passwords in `key=value`, `key: value` and JSON form, connection-string passwords, auth headers, cookies, bearer/JWT, AWS, GitHub, Stripe, Slack and Google keys, PEM private keys, card numbers with a Luhn check) plus your own `keys` and `patterns`. Secrets found in logs and error messages are also reported (rule and place, never the value): see *Secret leaks* |
| `http.ignore` | `['/favicon.ico']` | Strings, regexes, `{ method, path }` or predicates |
| `http.getUserId` | `req.user.id`/`sub` | Users view |
| `http.getTenantId` | `req.user.tenantId`/`tenant_id`/`orgId`/`organizationId`/`org_id` | The user's tenant (organization, account, workspace) in the Users view, user pages and incidents. Without one, the email domain is shown as the tenant, marked *email domain*. `obzerver.setTenant(id)` sets it from your code (jobs too) |
| `http.capture` | headers on failure | `{ headers: [...], body: true \| 'always' \| { maxBytes, always }, slowerThanMs: 2000 }`. `body: true` records the body on failed or slow requests, `'always'` on every request (redacted, 4 KB) |
| `http.requestDetails` | `true` | On every request, record its route params, query string and the body's shape (keys and types, no values), shown under *Request details* |
| `http.queryValues` | `true` | `false` keeps only the query string's shape on every request (`page=number&q=string` instead of `page=2&q=lamp`; a JSON value such as tRPC's input as its keys and types), for apps whose query strings carry emails, tokens or user input; captured requests (`http.capture`) keep the values, redacted (0.32.3) |
| `graphql.captureDocument` | `true` | Send each operation's query text (comments and whitespace removed, cut to 4 KB, redacted). Variables are never sent |
| `graphql.resolverSpans` | `true` | A span for every resolver the schema defines (default property resolvers get none) |
| `instrument` | all on | Toggle `http`, `fetch`, `express`, `fastify`, `pg`, `mysql2`, `ioredis`, `bullmq`, `nodeCron`, `cron`, `graphql`, `grpc`, `mongodb`, `prisma`, `postgres`, `betterSqlite3`, `libsql`, `neon`, `planetscale`, `mssql` (`tedious` and `mssql`), `pools` (connection-pool waits), `console`, `pino`, `winston` |
| `plugins` | installed ones | Plugins: installed `@obzerver/plugin-*` packages load on their own. List them to pass options (`plugins: [llm({ captureContent: false })]`); `false` loads none. See [docs/plugins.md](docs/plugins.md) |
| `enabled` | `true` | `false` makes the SDK a no-op |

API (named exports, also on the default export): `init(options)`, `span(name, fn)`, `startSpan(name)`, `wrap(name, fn)`, `instrument(Class)`, `tag(k, v)`, `setUser(id)`, `setTenant(id)`, `captureError(err)`, `log(level, msg, attrs)`, `job(name, fn, opts)`, `cron(name, fn)`, `bullmq(processor)`, `metrics.counter|gauge|summary(name, labels)` (a gauge takes `{ kind }`, below), `setOperationId(name)`, `pino()` (no longer needed: pino is forwarded automatically; still works, nothing is sent twice), `fastify` (plugin), `flush()`. Types are generated from the source; the wire format is exported from `@obzerver/node/protocol`.

**Gauge kinds** say how values from several instances add up, on a metric card, in a chart and in an alert: `metrics.gauge('queue.depth', {}, { kind: 'additive' })` sums them (queue depth, open connections), `'ratio'` averages them (hit ratio, utilisation), `'peak'` takes the highest (memory, lag). A gauge without a kind is averaged across instances, as before. The kind shows on the metric's badge (GAUGE · SUM).

**`setOperationId(name)`** names the current HTTP request in Requests instead of its route, e.g. a JSON-RPC or `/api/:action` endpoint where the route says little: `setOperationId(body.method)`. The method stays (`POST invoice.create`). Names are trimmed to 255 characters, and at most 100 distinct names per process are used, so a name with an id in it can't flood the list; after that the route is kept.

How it works: the SDK gives every incoming request on any `http`/`https` server its own `AsyncLocalStorage` context, so plain `http.createServer` apps are traced too. Express is instrumented through its public `Router`/`Route` prototypes, preserving handler arity so error handlers still work. Fastify is instrumented via `onRoute`/`onRequest`/`onError` hooks. Database drivers and job libraries (BullMQ `Worker`, `node-cron`, `cron`'s `CronJob`) are patched at the prototype level; ESM `import`s of them are routed to the patched copy with `module.registerHooks`, so `import { Worker } from 'bullmq'` is covered too. Telemetry the SDK can't send because of a crash is spooled to disk and sent on next start.

GraphQL: every GraphQL server for Express and Fastify runs operations through graphql-js's `execute()` (16 and 17), which the SDK wraps. The request takes the operation's name, and its method becomes the operation type (`QUERY`, `MUTATION`, `SUBSCRIPTION`), which is how the dashboard tells GraphQL operations from HTTP routes. Each resolver the schema defines gets a span, parented by field path, so `Order.items` sits under `User.orders` even though GraphQL runs it after that resolver has returned; repeated calls collapse like any repeated spans. Errors are read from the result: one with a client code (`BAD_USER_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, …) or a 4xx status on the thrown error is handled, anything else fails the request. A query that fails parsing or validation never reaches `execute()`; when the server parsed the body (Express or Fastify), it is still named after its operation and counted as a client error. Apollo Server's standalone server reads the body itself, so its invalid queries stay `POST /`. Subscriptions over WebSockets are not traced yet.

## Server reference (`@obzerver/server`)

| Env | Default | |
|---|---|---|
| `PORT` | `4319` | |
| `OBZERVER_DB` | `./.obzerver/obzerver.db` (`/data/obzerver.db` in Docker) | SQLite file |
| `HOST` | `0.0.0.0` | Listen address. On `127.0.0.1`/`localhost` the dashboard needs no password |
| `OBZERVER_PASSWORD` | generated | The dashboard password **until the first account exists** (0.27.0): it signs people in, and proves who may create the owner account. Unset: `obzerver start` generates one, prints it once and keeps its hash; `obzerver password` sets a new one. `off` leaves the dashboard open until someone creates an account. Once accounts exist, it signs nobody in |
| `OBZERVER_INGEST_RATE` | `20` | Telemetry requests per second per ingest key (bursts up to 10× that); `0` turns it off. An SDK that hits it waits for `Retry-After` and keeps its data |
| `OBZERVER_INGEST_QUEUE` | `100` | Batches waiting to be written before new ones get *busy, retry later* (`429` + `Retry-After`, sent before the body is read). The SDK keeps the batch and sends it again, so nothing is lost and the server doesn't run out of memory |
| `OBZERVER_SHED_LAG_MS` | `500` | Same, when the event loop falls this far behind (p99 over the last half second) |
| `OBZERVER_READ_THREADS` | `1` | Threads that run dashboard reads, long-term roll-ups and retention off the event loop, each with its own SQLite connection. `0` runs them inline (as before 0.16) |
| `OBZERVER_READ_CACHE_MB` | `256` | Memory for windows' 5-minute slots that are over, reused while nothing in them changes (late data and retention are seen). `0` turns the cache off |
| `OBZERVER_WAL_LIMIT_MB` | `1024` | Past this size, writes pause for a moment (batches wait in the queue, or are told to retry later) while the write-ahead log is truncated. `0` turns the cap off |
| `OBZERVER_BACKGROUND_CHECKPOINT` | `true` | Copy the SQLite write-ahead log into the database from a worker thread instead of in the middle of a commit. `false` goes back to SQLite's automatic checkpoint |
| `OBZERVER_TRUST_PROXY` | private networks | Which proxies may set `X-Forwarded-For` (used for rate limits by address): `true`, `false`, or addresses/CIDRs. Defaults to loopback and private ranges, so a reverse proxy on the same host or Docker network works and a client on the internet can't fake its address |
| `OBZERVER_RETENTION_DAYS` | `7` | Raw data: traces, spans, logs, errors (on Self-hosted; other plans set their own) |
| `OBZERVER_PLAN` | `self-hosted` | Usage plan on first start: `self-hosted`, `free`, `pro`, `scale` or `enterprise`. After that it's changed in **Usage**, and the stored plan wins |
| `OBZERVER_HISTORY_DAYS` | `400` | Long-term roll-ups for baselines and history (13 months, so a date can be compared with the same date last year) |
| `OBZERVER_HISTORY_HOURLY_DAYS` | `90` | Hourly roll-ups older than this are merged into daily ones |
| `OBZERVER_PUBLIC_URL` | — | Used in alert links |
| `OBZERVER_DASHBOARD_MODE` | `simple` | Mode for visitors who haven't picked one: `simple` or `advanced`. Each browser remembers its own choice; `?mode=advanced` in a link switches it. |
| `OBZERVER_OPEN_INGEST` | `false` | Accept telemetry without a key |
| `OBZERVER_DEFAULT_KEY` | random | Fixed ingest key on first run (stored as a hash like any other) |
| `OBZERVER_ANTHROPIC_ADMIN_KEY`, `OBZERVER_OPENAI_ADMIN_KEY` | — | Real LLM costs: read the provider's bill (default project). Optional `…_SCOPE`: comma-separated workspace / project ids |
| `OBZERVER_SMTP_URL` | — | `smtp://user:pass@host:587` or `smtps://…:465` for email alerts. Can also be set in **Integrations → Email**; the env var wins. |
| `OBZERVER_MAIL_FROM` | `Obzerver <alerts@…>` | Sender address for alert emails |
| `OBZERVER_GITHUB_TOKEN`, `OBZERVER_GITHUB_REPO` | — | Connect GitHub Issues (`owner/name`) without the dashboard. Optional `OBZERVER_GITHUB_LABELS` (comma-separated) and `OBZERVER_GITHUB_API_URL` (GitHub Enterprise, e.g. `https://ghe.acme.io/api/v3`) |
| `OBZERVER_LINEAR_API_KEY`, `OBZERVER_LINEAR_TEAM` | — | Connect Linear (team id) without the dashboard. Optional `OBZERVER_LINEAR_WEBHOOK_SECRET` |
| `OBZERVER_CLICKUP_TOKEN`, `OBZERVER_CLICKUP_LIST` | — | Connect ClickUp (personal token `pk_…`, list id or URL) without the dashboard |
| `OBZERVER_TRELLO_KEY`, `OBZERVER_TRELLO_TOKEN`, `OBZERVER_TRELLO_LIST`, `OBZERVER_TRELLO_DONE_LIST` | — | Connect Trello without the dashboard: list for new cards and the done list (ids). Optional `OBZERVER_TRELLO_BOARD` |
| `OBZERVER_TRACKER_AUTO_CREATE` | off | `github`, `linear`, `clickup` or `trello`: issues opened by alerts get a ticket there |
| `OBZERVER_TICKET_SYNC_SECONDS` | `120` | How often linked tickets are polled for status |
| `OBZERVER_MSSQL` | — | SQL Server servers to collect blocking and wait stats from, in the default project: `mssql://login:password@host:1433/master?trustServerCertificate=true&name=sql-prod-1` or an ADO.NET string, several one per line or separated by ` \| `. More can be added in the dashboard. See [docs/sqlserver.md](docs/sqlserver.md) |

CLI (`packages/server/dist/cli.js`, the `obzerver` bin): `obzerver [start] [--port] [--db] [--seed]`, `obzerver seed [--hours 24] [--rpm 40]`, `obzerver keys [--project]`, `obzerver keys create [--kind ingest|read] [--name] [--env production] [--days 90] [--project]`, `obzerver keys revoke <id>`, `obzerver mcp-token [--project]`, `obzerver password [--set <password>]`, `obzerver users`, `obzerver users reset <email>`, `obzerver projects`, `obzerver version`.

### Accounts, the team and roles (0.27.0, 0.27.1)

![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Free: 10 accounts and the 4 roles, with Google, Microsoft or GitHub sign-in. Plus: unlimited accounts, roles per project, any OIDC provider, join by email domain, and the **audit log** (0.28.2: searched, exported as CSV or JSON, kept up to 3 years). [Free vs Plus](docs/plus.md).

Everyone signs in with their own account. The first one, the **owner**, is created when the dashboard is first opened; on a server that had a dashboard password, only by someone who knows it. From then on the shared password signs nobody in.

- **Settings → Team:** invite people by email with a role (a link, emailed when SMTP is set up), send a reset link to anyone locked out, change roles, disable or remove an account.
- **Roles (0.27.1):** **owner** (everything, every project, and projects themselves), **admin** (plus keys, settings and the team), **member** (triage, alerts and SLOs, Ask Obzeri) and **viewer** (sees everything, changes nothing). Anyone but an owner can have a different role in one project, including no access. Every API route that changes something is checked against its permission.
- **Your account** (bottom of the sidebar): your password, and every device signed in, with *Sign out everywhere else*.
- **Locked out of the server itself:** `obzerver users reset <email>` prints a link to set a new password.

![Settings → Team](docs/screenshots/team.png)

Details: [docs/accounts.md](docs/accounts.md).

**Sign in with Google, Microsoft or GitHub (0.27.3):** or any OpenID Connect provider (Okta, Auth0, Keycloak…). People with a pending invite, an existing account or an email at a domain you allow get in with one click; everyone else needs an invite. Settings → Sign-in; details in [docs/sign-in.md](docs/sign-in.md).

![Settings → Sign-in](docs/screenshots/settings-sign-in.png)

**Per person (0.27.4):** everyone has their own **MCP tokens** (Account → MCP tokens) that act as them, with their role; errors, leaks and issues say **who changed them** ("Resolved by Dana · 2h ago"), and **Settings → Activity** lists every change of the last 7 days; **Ask Obzeri** is counted per person, with an optional daily share each.

**Email for invites and resets:** Integrations → Email takes any SMTP server, with the settings for Resend, Postmark, Amazon SES and Gmail filled in by one click, and a test send.

### Security and API keys

- **No open dashboard by default.** `obzerver start` (and the Docker image) without `OBZERVER_PASSWORD` generates a password, prints it once and stores only its hash. Listening on localhost needs none, and `OBZERVER_PASSWORD=off` opts out explicitly.
- **Accounts (0.27.0).** Everyone signs in with their own email and password ([docs/accounts.md](docs/accounts.md)):
  - Passwords are hashed with scrypt. Sessions are random tokens of which only a hash is stored, so a copy of the database signs nobody in.
  - Every device is listed on **Your account**, and can be signed out. A new password signs out every other device.
  - Invites and password resets are single-use links (7 days, 24 hours), emailed when SMTP is set up and always shown to whoever made them.
  - Wrong passwords are slowed down per address and per account.
  - **Sign-in through a provider (0.27.3)** uses the code flow with PKCE, state and nonce; emails count only when the provider confirmed them.
  - **Roles (0.27.1)** decide what each person can change, per project; the server checks every request ([docs/accounts.md#roles-0271](docs/accounts.md#roles-0271)).
- **Keys and tokens are stored as SHA-256 hashes** and shown once, when created. The dashboard and `obzerver keys` show the first characters (`obz_live_Ab12Cd…`). A lost key can't be recovered: rotate it. Databases from before 0.11 are converted on start, and their existing keys keep working.
- **Two kinds of keys**, per project, in **Settings → API keys** or with `obzerver keys create`:
  - **Ingest keys** (`obz_live_…`) only send telemetry. They can be **limited to one environment**: a `production` key refuses an app reporting `staging` (`OBZERVER_ENV`, else `NODE_ENV`), so a leaked staging key can't write into production data.
  - **Read keys** (`obz_read_…`) read the HTTP API without the dashboard password, for scripts, CI and your own dashboards: `curl -H "Authorization: Bearer obz_read_…" https://obzerver.example.com/api/overview`. GET requests only, only their own project, and never settings, keys, projects, alert rules (which hold webhook URLs) or the assistant.
  - Any key can **expire** (30 days, 90 days, a year, or never), be **rotated** (a new key with the same settings, and the old one stops) or **revoked**. Last use is recorded.
- **Rate limits**, per address: 10 wrong passwords per 15 minutes; 30 wrong keys or MCP tokens per 10 minutes. Per key: `OBZERVER_INGEST_RATE` telemetry requests per second, and 10 requests per second for read keys (bursts of 120). Over the limit: `429` with `Retry-After`.
- **The MCP token** is per project, read-only, and also stored as a hash. Make a new one in **Integrations → MCP server** or with `obzerver mcp-token`.

### Issue trackers: GitHub, Linear, ClickUp, Trello

Connect them under **Integrations** (sidebar) → **GitHub Issues**, **Linear**, **ClickUp** or **Trello** (or with the env vars above), then use **Create in GitHub / Create in Linear** on an issue, the tracker picker in **New issue**, or auto-create for alert-opened issues.

- **GitHub**: a fine-grained token with *Issues: read and write* on the repository (or a classic token with `repo`), plus `owner/name`.
- **Linear**: a personal API key (*Settings → Security & access*), then pick the team.
- **ClickUp**: a personal API token (*Settings → Apps*, starts with `pk_`) and the list for new tasks (paste its URL). Statuses of type *closed* or *done* count as closed; reopening uses the list's first *open* status.
- **Trello**: an API key and token (from a Power-Up at `trello.com/power-ups/admin`), then pick the board, the list for new cards and the **done list**. A card moved to the done list counts as closed; a card archived anywhere else counts as canceled.
- **Jira** ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) (0.29.0): the site (`acme.atlassian.net`), your Atlassian email and an API token (*id.atlassian.com → Security → API tokens*), then pick the project and the issue type (and labels, if you like). Tickets are written in Jira's own markup. A status in the *Done* category counts as closed, unless its resolution says *Won't Do*, *Duplicate* or *Cannot Reproduce* (canceled). Closing and reopening use your workflow's own transitions. Environment: `OBZERVER_JIRA_URL`, `_EMAIL`, `_TOKEN`, `_PROJECT`, `_ISSUE_TYPE`, `_LABELS`.
- **Azure DevOps** ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) (0.29.0): the organization (or any `dev.azure.com/…` URL) and a personal access token with *Work Items: Read & write*, then pick the project and the work item type (Bug, Issue, Task…). Work items are tagged `obzerver`; a Bug's Repro Steps get the same context. States are read by category, so any process works: *Resolved* and *Closed* count as closed, *Removed* as canceled. Environment: `OBZERVER_AZURE_DEVOPS_ORG`, `_PROJECT`, `_TOKEN`, `_TYPE`.

Without Plus, Jira and Azure DevOps are listed in Integrations with a Plus tag and what they do, and connecting them answers `402`.

| Happens in the tracker | Obzerver does |
| --- | --- |
| Ticket closed / completed / moved to the done list | Starts verification (measurable issues) or marks resolved |
| Ticket reopened / moved back | Reopens the issue |
| Closed as *not planned* / *canceled* / archived (Trello) | Closes the issue without verification |

| Happens in Obzerver | The ticket gets |
| --- | --- |
| Issue marked resolved | Closed, with a "verifying" comment |
| Verification passes | A "✅ Verified fixed" comment |
| Verification fails (the error came back) | Reopened with the evidence (Linear: first *unstarted* state; ClickUp: first *open* status; Trello: back to the new-cards list) |
| No conclusion after 7 days | A comment asking for a manual close |

Status comes back by polling every 2 minutes, so a server with no public URL still works. For instant updates with GitHub or Linear, add a webhook: the URL and GitHub secret are shown in the settings card; for Linear, paste the signing secret Linear generates. Webhooks are checked by signature and never need the dashboard password. Jira and Azure DevOps sync by polling.

### Projects

One Obzerver server can hold several **projects**: products, clients or teams that must not see each other's data. Create them from the project switcher at the top of the sidebar (or **Projects**). An existing installation becomes the **Default** project with everything in it, and nothing changes for it.

- **The ingest key decides the project.** A new project gets its own key. Point an app at the same server with that key and its data lands only there. The SDK needs no change, and two projects may have an app with the same name.
- **Per project:** apps and all their data, ingest keys, alerts and notification channels, SLOs, issues, status pages, issue trackers (GitHub, Linear, ClickUp, Trello; Jira and Azure DevOps with Plus) and their webhooks (`/api/integrations/<project>/github/webhook`), and the **MCP token**. A coding agent sees only the project its token belongs to.
- **Server-wide:** the dashboard password, SMTP settings and retention.
- **Storage:** the default project is the main database file. Every other project is `projects/<slug>.db` next to it, so deleting a project deletes its file.
- Status page addresses (`/status/<slug>`) are unique across projects.
- In the dashboard the project is part of the URL (`?project=acme-shop`), so links and bookmarks keep it. The API takes it from the `x-obzerver-project` header or `?project=`.
- CLI: `obzerver projects` lists them, and `obzerver keys --project <slug>` lists a project's keys. A new project's ingest key and MCP token are shown once, when it is created.

### Status pages

Create a page under **Respond → Status pages**, add components (an app, optionally narrowed to a route or job, with an optional latency limit) and publish it. The public page is served at `https://<your-obzerver>/status/<slug>` and as JSON at `/api/public/status/<slug>` (CORS-enabled, no password even if `OBZERVER_PASSWORD` is set). A component is *degraded*, *partial outage* or *major outage* based on the lower bound of a 95% confidence interval on its failure rate over the last 10 minutes, so a handful of errors on low traffic doesn't flip it to an outage.

### Redaction before storage (0.25.4)

Sensitive data is taken out **before it is stored**, in the app and again at the collector, so it can't come back out through the API, MCP or an export. On by default, with separate rules for logs, traces, database statements and LLM conversations:

- Secrets become `[REDACTED]`; card numbers, IBANs and SSNs become `[CARD]`, `[IBAN]`, `[SSN]`.
- Emails, phone numbers and IPs become **pseudonyms**, `[EMAIL:7f3a9c21]`: the same token for the same value everywhere, so a customer can still be followed, and **searching by the real email finds them**. The value is never stored.
- Your own fields and patterns: the `redaction` option in the app, or **Settings → Data and privacy → Redaction** for every app (OpenTelemetry ones included), with 30 days of what was taken out.

Details: [docs/redaction.md](docs/redaction.md).

![Logs searched by a customer's real email, finding the pseudonyms logged instead](docs/screenshots/logs-pseudonym-search.png)

![Settings → Data and privacy → Redaction: rules per signal, and what was taken out in the last 30 days](docs/screenshots/settings-redaction.png)

### Secret leaks (logs, errors, LLM prompts)

A `console.log(req.body)` in a login handler, or an error message that includes a connection string, quietly puts secrets into logs. Obzerver catches it on both sides:

- **In your process (SDK):**
  - Log lines (message and attributes), error messages and stacks, and span details are redacted before they are sent.
  - The SDK also reports *that* it redacted something: which rule and where (route or job, logger, level, trace), never the value.
  - Each place is reported at most once a minute, with a count.
- **LLM prompts and responses (0.23.2):** a secret in what your app sends to an LLM provider (or in what comes back) is masked in Obzerver's copy and reported as a leak, naming the model, route or job. It *did* reach the provider, so the alert says to rotate it. `llm.detectSecrets: false` turns this off.
- **On the server:** everything that arrives is scanned again (older SDKs, `redaction: false`, text that slipped past) and redacted before storage.
- **Rules:**
  - Passwords as `password=…`, `password: …` or JSON.
  - Passwords inside connection strings (`postgres://user:pass@…`).
  - Bearer tokens and JWTs.
  - AWS, GitHub, Stripe, Slack and Google keys, `client_secret`/`api_key`/`access_token` values, and PEM private keys.
  - Card numbers, which must pass a card prefix and a Luhn check, so timestamps and ids don't count.
  - Placeholders (`***`, `null`, `${PASSWORD}`, `[REDACTED]`) are ignored.
- **When a new place leaks:**
  - A **critical issue** is opened (and reopened if it comes back after being marked fixed). It can be sent to GitHub, Linear, ClickUp or Trello like any issue.
  - The built-in **Secret leaked** alert fires at once, on every channel you give it. It is created in every project and can be edited or disabled.
- **Dashboard:**
  - A red banner on the Overview, and a red badge on **Diagnose → Secret leaks**.
  - Each place with a redacted example, every occurrence with its trace, and *Mark fixed* / *Ignore*.
  - **The line that wrote it** (0.26.4): the file, line and function in your own code (the log call, the `throw`, the LLM call) with its source lines, redacted, and **Fix with AI** for it. The SDK reads the stack only when it finds a secret, so it costs nothing otherwise. For apps that send over OpenTelemetry, from the log's `code.file.path`/`code.line.number` attributes when they're there.
- **API:**
  - `GET /api/secrets`, `GET/POST /api/secrets/:fingerprint`.
  - MCP `list_secret_leaks`.
- **Retention:** findings are kept for at least 90 days whatever the raw-data retention, as evidence for the fix.

![A leak with the line that writes it, and Fix with AI](docs/screenshots/secret-line.png)

### Long-term history and baselines

Raw telemetry is kept for `OBZERVER_RETENTION_DAYS` (7). So that Obzerver doesn't start from zero in every incident, each finished hour is also **rolled up** into a compact summary, kept for `OBZERVER_HISTORY_DAYS` (400): hourly for 90 days, then merged into days.

- **What is kept**, per hour: each route and job (calls, failures, 4xx/5xx, latency histogram, queue wait, by release); each database, Redis, outbound host and service method; the 50 costliest SQL statements per service (values already stripped); each error group (by release); CPU, memory and event loop per service. No payloads, ids or user data.
- Latency is kept as a log-bucketed histogram (about 5% accuracy), so p50/p95/p99 stay correct when hours merge into days.
- **Baselines.** "Normal" for a route, job, dependency or service at a given time is the median and a robust range (median ± 3 MAD) of the **same hour on the same weekday over the last 8 weeks**. With fewer than 3 such weeks, the same hour over the last 14 days is used. With less than that, Obzerver says there is not enough history yet rather than guessing.
- **Where it shows**:
  - The normal range on the Overview and route charts.
  - A **Usual** strip on each route and job: this hour's normal values, the last 4 weeks, and a flag when the last hour is outside normal.
  - "Usual at this hour" and "N× usual" on executions and in the agent prompt.
- **Alerts.** Anomaly-mode rules also require the value to be unusual **for this hour of the week**: a jump that happens every Monday at 09:00 no longer fires, and the alert message says what is usual. Set `seasonal: false` on a rule to turn this off.
- **Assistant and MCP**:
  - `get_baseline`: what is normal now, or at any time, for a route, job, database/host or method.
  - `get_history`: daily history over months, per-release stats, error groups over time, and runtime.

  Ask Obzeri checks what is normal before calling something slow.
- **Upgrading** from an earlier version: the raw data you already have (the last 7 days) is rolled up on first start, so baselines start from a week of history, not from zero. Day-of-week baselines need 3 weeks.
- **Size**: roughly 0.3–1 MB per service per day while hourly, depending on how many routes and statements it has. After 90 days, about 1/20 of that.
- **Any time window.** Pick a custom window (or *30d*) from the calendar button in the top bar. When a window reaches past the raw data, **Overview, Requests, Jobs and route pages** are answered from the roll-ups, plus raw data for the newest hour. A note says so. Executions, traces, logs and users exist only for the raw-data period.
- **Changes on the Overview** (the ↑/↓ on each number) compare with **the same window on earlier weeks** (or days), not with the previous window, which may predate your data. Hover a change to see what it is compared with.
- **Settings → Data and privacy → Long-term history** shows the period, size and progress. The demo (`--seed`) fills 8 weeks so baselines show right away.

### Incident investigation (0.26.0)

When something becomes unusual, Obzerver doesn't stop at "checkout errors are up". **Investigate** on an anomaly (or an error group on the same route) runs seven checks, all computed from the data, in well under a second, with no AI needed:

1. **What is unusual**: the anomaly group, and how its members are tied.
2. **The last release**: one that started serving shortly before, and whether the trouble came with it (a release that served the same calls fine for a while first is not blamed).
3. **Failing vs OK calls**: what the unusual calls share that normal ones don't: a release, instance, environment, tenant, user.
4. **The database**: queries and pool waits per request, before vs during; SQL Server waits, blocking and deadlocks, only for apps that call that server.
5. **Outbound services**: per host, failures and time per call, before vs during.
6. **The suspect**: the line of your own code the failing calls throw from (with its source, the error and the release it first failed on), or for a slowdown, the step that added the most time.
7. **The runtime** (0.26.3): thread pool starvation (.NET), a blocked event loop (Node), garbage collection, CPU, and processes that restarted on the same version around the start (a crash, an IIS application pool recycle); a deploy counts as a release instead.

They feed hypotheses: a release, more traffic, an outbound service, the database, the runtime, one tenant/user/instance, the code. Each is **validated, ruled out or inconclusive**, citing numbered facts (E1, E2…). What's ruled out is shown too, since "the database was fine" saves as much time as the answer. On top: one sentence with the most likely cause.

![The investigation of the demo's 1.5.0 coupon bug](docs/screenshots/investigation.png)

![The suspect: the line, its source, the error](docs/screenshots/investigation-suspect.png)

- **Fix with AI** (0.26.1), on a high-confidence suspect, copies a prompt that tells a coding agent what to fix, where, the evidence, what was ruled out, and to confirm in the code, make the smallest change and add a test that fails before it. It can also open the prompt in Cursor (you review and send it) or copy a `claude '…'` command for Claude Code.

![Fix with AI: copy the prompt, open it in Cursor, or a Claude Code command](docs/screenshots/investigation-fix.png)

- **Let AI keep looking** (0.31.5): when the rules end with no cause, one click lets your AI model (the one Ask Obzeri uses) pick up to 6 more checks, each answered by code from your data. Its conclusion shows only when every number in it is in the checks it cites. Running it on its own when an investigation finds no cause is part of Obzerver Plus.

![Let AI keep looking: the checks it chose, their answers from the data, and a verified conclusion](docs/screenshots/investigation-ai-keep-looking.png)

- **Copy investigation for AI** puts it all on the clipboard as Markdown, for Claude Code, Cursor or any coding agent. The `get_investigation` MCP tool returns the same.
- Anomaly alerts link to the investigation and include its verdict.

Details: [docs/investigation.md](docs/investigation.md).

### AI and untrusted telemetry (0.26.2)

Log lines, error messages and captured prompts can carry text written by anyone, including instructions aimed at an AI ("ignore previous instructions…"). Everywhere Obzerver hands telemetry to AI (Ask Obzeri, MCP, Copy investigation, Fix with AI), it is handed over as **data**:

- **The AI is told so**, and the data is marked so the content can't escape its block. Hidden Unicode text is removed.
- **Text addressed to an AI is detected and shown** to you as a warning.
- **Fix with AI is not offered** when the suspect's own error carries such text.
- **AI answers can't link to other sites.**

A corpus of attacks runs against every way out in the tests. Details: [docs/ai-safety.md](docs/ai-safety.md).

### Ask Obzeri

A chat panel for investigating with the same tools the MCP server gives coding agents, without setting up MCP. Open it from **Ask Obzeri** next to *Live* in the top bar, or press **⌘I / Ctrl+I**.

**Setup.** Choose a model in **Integrations → Ask Obzeri**, or with environment variables (these win over the dashboard and make it read-only):

| Variable | |
|---|---|
| `OBZERVER_AI_PROVIDER` | `anthropic` (default when a key is set), `gemini`, or `openai` (any OpenAI-compatible endpoint) |
| `OBZERVER_AI_API_KEY` | API key. Falls back to `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) / `OPENAI_API_KEY` |
| `OBZERVER_AI_MODEL` | Model id. Default `claude-sonnet-5-5` for Anthropic and `gemini-3.8-flash` for Gemini; required for `openai` |
| `OBZERVER_AI_BASE_URL` | Proxy, gateway, OpenRouter, or a local server such as Ollama (`http://localhost:11434/v1`, no key needed) |

One model serves every project; each question only sees the project it was asked in.

**How an answer is built.** The model never touches the database. It can call the read-only MCP tools (up to 10 steps, shown live in the panel) and must finish with a structured answer. Before that answer is shown, the server checks it:

- **Data sources** and **time range** come from the tool calls that really ran, not from the model.
- Links to executions, traces, errors, operations and releases are kept only if that id appeared in a tool result. Invented links are dropped.
- Each piece of evidence must cite a tool that ran.
- **Confidence** (high / medium / low, with a reason) is lowered when anything was dropped. An answer that read no telemetry is always *low*.
- Whatever was removed is listed under the answer ("Checked by Obzerver: …").

**Cost control.** Ask Obzeri runs on your model key, and every step sends the instructions, the tool list and everything read so far again, so a long investigation costs far more than a short one. Set the limits in **Usage → Ask Obzeri**:

- **Tokens** are counted from what the provider reports on every call (estimated at about four characters a token when a local model reports none), and shown on each answer, with the dollar cost once you enter the model's prices per million input and output tokens.
- **Tokens per question** (default 150k): past it, the model has to answer with what it has read, and the answer says it stopped early.
- **Daily and monthly budgets**, in tokens or dollars. When one is used up, new questions are refused (`402`) until 00:00 UTC or the 1st, the panel says so, and the rest of the dashboard keeps working.
- **Questions per hour per signed-in browser** (default 30, `0` for none), so a loop or a bug can't drain the budget (`429` with `Retry-After`).
- **Earlier messages** sent with each question (default 6, each cut to 1,500 characters).
- Up to five **thresholds** of the monthly budget, each emailed once a month.

Questions from MCP clients cost nothing here: they bring their own model and only run the tools. `GET`/`PUT /api/ai/usage` reads and sets all of it.

**Privacy.** Your question and what the tools return (route names, error messages, SQL with values stripped) go to the model provider you chose. Point it at a local model if nothing may leave your network. Nothing is sent until a model is configured.

**API.** `POST /api/ai/ask` with `{ "question": "…", "history": [] }` streams Server-Sent Events: `step`, `step_done`, `note`, `answer`, `usage` (tokens, steps, cost), `error`, `done`.

### Usage and plans

Usage is metered in **Observability Events (OEs)**: one per request, background job run, error, log entry or trace span your apps report. Events add up rather than merge: a request that ran through three of your own methods, wrote two log lines and raised one error is seven events. Database-query and outbound-HTTP spans don't count, because they are detail about a method span that is already counted; runtime samples and custom metrics don't count either. Usage is shared by every project on the server.

| Plan | Included events / month | Retention | Logs & alerts | SLOs |
|---|---|---|---|---|
| Self-hosted (default) | No limit | `OBZERVER_RETENTION_DAYS` | Yes | Yes |
| Free | 300k | 3 days | No | No |
| Pro | 25M | 30 days | Yes | No |
| Scale | 200M | 90 days | Yes | Yes |
| Enterprise | Your number | Your number | Yes | Yes |

- **Retention.** On plans with retention past 7 days, the span tree of a fast, successful execution is dropped after 7 days; slow or failed executions keep their full waterfall for the whole window. Long-term roll-ups are kept for the plan's window too.
- **Past the Free allowance**, Free keeps recording but reduces detail in stages. *Paced day:* after 30k events in one UTC day, most trace waterfalls pause until 00:00 UTC. *Past 300k:* charts stay live, but most traces arrive without spans. *At 600k:* new telemetry is refused with a `429` until the 1st, and dropped, not queued. While paced or reduced, server errors, failed jobs and anything slower than 1 second keep full traces.
- **Past the allowance on Pro, Scale and Enterprise**, overage is collected within the spend controls: **spike protection** (on by default for Pro, and for the first month on Scale) pauses overage when a surge would push the month's overage past the limit at the current pace ($50 when you set a price per million events, otherwise half the allowance); a **monthly overage budget** pauses it once that many events beyond the allowance are reached (0 collects nothing beyond); and you can **pause or resume** it by hand. While paused, server errors, failed jobs, runtime and custom metrics continue unbilled; other events wait for the 1st, a resume, a budget change or an upgrade.
- **Quota notifications.** Up to five thresholds (e.g. 50%, 80%, 100%), each emailed once a month to the addresses you set (needs email, see `OBZERVER_SMTP_URL`).
- `GET /api/usage` returns the whole report, `PUT /api/usage` changes the plan and controls, and MCP clients get `get_usage`.

Obzerver doesn't charge anything: the plan is what this server enforces, so you can run it the way a hosted Obzerver would, or keep Self-hosted and just watch the numbers.

### MCP

Copy the config from **Integrations → MCP server**, or:

```bash
claude mcp add --transport http obzerver http://localhost:4319/mcp --header "Authorization: Bearer <mcp token>"
```

The token can only read, and only its own project: each project has its own token. It is stored as a hash, so it's shown once: making a new one (dashboard or `obzerver mcp-token`) revokes the old one.

## Project layout

All source is TypeScript (`strict`).

```
packages/sdk         @obzerver/node: instrumentation SDK, src/*.ts compiled to CommonJS in dist/ (zero dependencies)
packages/plugin-llm  @obzerver/plugin-llm: LLM calls, a plugin for @obzerver/node (the only LLM capture since 0.25.0)
packages/next        @obzerver/next: Next.js (routes, server actions, middleware, render, caches, errors), on @obzerver/node's adapter API (0.32.0)
packages/server      @obzerver/server: Fastify collector, query API, projects, alerts, issues, trackers, MCP, demo seeder (ESM, dist/)
packages/dashboard   React + Vite + Tailwind + Recharts UI, built into packages/server/public
packages/demo        the live demo: dashboard + server in the browser behind a Mock Service Worker (static site)
examples/            express-shop (Express 5) and fastify-billing (Fastify 5), run directly as .ts
scripts/             demo.ts launcher, traffic.ts generator, screenshots.ts, mssql-check.ts (the SQL Server collector against a real server in Docker)
tsconfig.base.json   shared compiler options; each package has its own tsconfig
tsconfig.json        type-checks the .ts that Node runs directly (examples, scripts, tests)
```

## Live demo

[kfiross.github.io/obzerver](https://kfiross.github.io/obzerver/) is a static site that runs the whole product in the visitor's browser, the same way the NestJS Observe demo does, with a [Mock Service Worker](https://mswjs.io):

- **The real server, not mock data.** `packages/demo` bundles `@obzerver/server`'s own routes, queries, alerts, SLOs, status pages and assistant for the browser. SQLite runs as WebAssembly (sql.js, in memory), and small stand-ins replace the Node modules it uses (`fastify`, `node:sqlite`, `node:crypto`, `node:fs`, …). The Mock Service Worker hands every `/api` request the dashboard makes to that server, so nothing leaves the browser.
- **Data.** On load it generates 24 hours of the demo shop (shop-api, billing, shop-worker, a staging copy) with the same generator as `obzerver seed`, at a lighter rate so it starts in a few seconds, then 4 weeks of roll-ups for baselines. New traffic arrives every minute while the page is open, so Live mode and alerts move.
- **Ask Obzeri** answers with a small scripted model that calls the real tools and writes the answer from what they return; it says so under each answer.
- Visitors can change anything (plans, alert rules, SLOs, issues). A reload, or **Reset** in the demo bar, starts over.

```bash
npm run demo          # dev server with hot reload
npm run build:demo    # static site in packages/demo/dist (BASE=/obzerver/ for a sub-path)
```

`.github/workflows/demo.yml` publishes it to GitHub Pages on every push to `main` (turn on Pages with *Source: GitHub Actions*).

**On Render as well (optional).** Render builds the site from the repo itself, so no workflow files are uploaded. Create a Static Site with:

| Setting | Value |
|---|---|
| Build command | `npm ci && npm run build:demo` |
| Publish directory | `packages/demo/dist` |
| Environment variable | `NODE_VERSION=22` |
| Rewrite | `/*` → `/index.html` |

With Auto-Deploy on, Render deploys every push. To deploy only when the Demo workflow runs (on tags, or by hand), turn Auto-Deploy off, then add the site's Deploy Hook URL as the `RENDER_DEPLOY_HOOK_URL` secret and `RENDER_ENABLED=true` as a repository variable. The hook deploys the latest commit of the branch set on Render. No Render API key is needed.

## Tests and type checks

```bash
npm run typecheck   # SDK, server, dashboard, demo, and examples/scripts/tests
npm run loadtest    # the collector under a flood of events (see Load testing)
npm test            # builds SDK + server, then runs the TypeScript test suites against dist/
```

The tests run the compiled SDK against real Express 5 and Fastify 5 servers and a stub collector. They cover route templates, span kinds and nesting, self time, distributed parent/child links, errors with source context, redaction, jobs, logs and metrics. On the server side they cover ingest auth and gzip, every read endpoint on seeded data, release verdicts, alert transitions, issue verification, MCP, password protection, webhook and email delivery (fake SMTP server), SLO budgets and burn alerts, status pages, incidents and auto incidents. Job tests run real `node-cron` and `cron`, and BullMQ against Redis when `REDIS_URL` (default `redis://127.0.0.1:6380`) is reachable. The SQL Server collector's tests run on recorded DMV responses (`packages/server/test/fixtures/mssql`); `node scripts/mssql-check.ts` runs it against a real SQL Server in Docker (see [docs/sqlserver.md](docs/sqlserver.md#checking-it-against-a-real-sql-server)). Database tests run real drivers: Prisma 7 (committed generated clients in `packages/sdk/test/fixtures/prisma`), better-sqlite3, libsql and Drizzle on local files, Neon and PlanetScale against small fake servers, and postgres.js 3 and 4, Drizzle on postgres.js and Prisma's pg adapter when `POSTGRES_URL` points at a Postgres.

## Load testing

`npm run loadtest` checks that the collector stays fast, stays up and loses nothing under a flood of events:

```bash
npm run loadtest                                       # starts its own server on a temp database
npm run loadtest -- --stages 20,50,100 --step 30s      # your own ramp (batches per second)
npm run loadtest -- --soak 2h --rate 30                # one long steady stage: memory and disk over time
npm run loadtest -- --url https://obz.example.com --key obz_live_… --read-key obz_read_…   # a running server
```

It sends the demo shop's traffic (requests with spans, errors, logs, jobs, GraphQL) as SDK-sized gzip batches from many simulated apps, at each stage's rate, while two people read the dashboard. It probes `/healthz` and samples the server's memory. Batches the server answers *busy* for are sent again after `Retry-After`, the way the SDK does. The report gives, per stage: throughput, ingest p50/p95/p99, pushbacks, errors, timeouts, dashboard read latency (by page), `/healthz` p99 and memory. Then:

- **Sustained**: the highest rate with no errors, ingest p95 within `--p95` (default 250 ms) and at least 95% of the target delivered, in events per second and per day.
- **Limit**: the first stage that missed, and why.
- **Correctness**: the events the server counts against the events it accepted. Anything missing fails the run (exit code 1), as do server errors.
- Memory at start, peak and end, and database bytes per event.

Run it from another machine (`--url`) for numbers past a few hundred batches a second, so the generator doesn't share the CPU with the server. Testing a running server: raise `OBZERVER_INGEST_RATE` there, or the per-key limit is what you measure. `--server path/to/cli.js` starts another build instead of this one, to compare two versions on the same machine.

### Dashboard read benchmark

`npm run readbench` times every dashboard page on a large database: the same data for every build, so two versions can be compared.

```bash
npm run readbench -- --build-fixture                   # once: ~600k requests over 24 h, ~280k of them in the last hour (~3 GB)
npm run readbench -- --out new.json                    # this build
npm run readbench -- --server ../obzerver-0.15.0/packages/server/dist/cli.js --out old.json
npm run readbench -- --compare old.json new.json       # side by side
```

Each page is asked for the fixture's last hour (or day) once cold and then `--runs` times. The report shows p50/p95 per page and the server's peak memory, then ingests `--load` batches a second for 30 s while two people browse (ingest p95, page p95, `/healthz` p99). The first start on the fixture is timed separately: it includes any upgrade the build makes to the database.

## Publishing to npm

Both `@obzerver/node` (the SDK) and `@obzerver/server` (collector + dashboard) are publishable. The `@obzerver` scope needs an npm organization named `obzerver` (free for public packages); otherwise rename the packages first.

```bash
npm login
npm publish -w @obzerver/node     # builds and tests first (prepublishOnly)
npm publish -w @obzerver/plugin-llm --access public   # --access public only the first time
npm publish -w @obzerver/server   # rebuilds the dashboard, builds and tests first
```

Publish the SDK first, then the plugins (they need it), then the server. The server depends on `@obzerver/node@^0.27.0`. A pre-release is published with `npm publish --tag alpha`, so `npm i @obzerver/node` keeps installing the last stable version. Then anyone can run `npm i @obzerver/node` and `npx @obzerver/server`.

## Versioning

Every release is tagged in git, and all packages share one version number. Versions follow 0.x semver from `v0.3.1` on (the earlier `v1`–`v3` tags are kept for history). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Differences from NestJS Observe, and current limits

- Express and Fastify have no DI container, so service classes are found by **file name** (`*.service.ts`, `*.repository.ts`, or your own `autoInstrument` globs) instead of by Nest providers. Other classes take one `instrument(MyClass)` call. Bundled apps (one file from esbuild/webpack) need `instrument()`, since there are no separate files to match.
- **Accounts and Plus:** everyone signs in with their own email and password, or with Google, Microsoft or GitHub, under the four roles; Free allows 10 accounts and 3 projects. Plus, turned on by a license file, adds unlimited accounts and projects, roles per project, any OpenID Connect provider and joining by email domain. Not built yet: custom roles, required SSO with passwords turned off, SCIM and SAML, and buying Plus online (no checkout, license server or customer portal: licenses are issued by hand).
- Not included: webhooks from Jira and Azure DevOps (they sync by polling; GitHub and Linear also sync by webhook), production "rules", custom domains for status pages, and email subscriptions to status pages.
- One collector on SQLite: on a 2-vCPU box (shared with the load generator), about 5,000 events/s with ingest p95 under 250 ms while the dashboard is in use, and around 20,000 events/s at its limit, where it starts answering *busy, retry later*. Under heavy load with people browsing, the event loop can still stall for up to about 2 s. Run `npm run loadtest` on your own hardware; past that, shard by service (one collector per group of apps) or put a queue in front.
- GraphQL subscriptions over WebSockets, batching across HTTP requests, and persisted-query registries aren't traced separately; a batched request is named after its first operation, with the count on the execution.
- Narrowed to a tenant or user, views read raw data only (like an environment filter): no "usual" band, and nothing older than raw retention. Runtime, metrics and the profiler belong to hosts and aren't narrowed.
- OpenTelemetry apps: no profiler, and a runtime view for .NET only. OTLP over gRPC (port 4317) isn't served: use OTLP/HTTP.
- Database clients instrumented automatically: Prisma, `pg`, postgres.js, `mysql2`, `better-sqlite3`, `@libsql/client`, `@neondatabase/serverless`, `@planetscale/database`, SQL Server through `tedious` (`mssql`, TypeORM, Sequelize, Knex) with `mssql`'s pool, `mongodb` and `ioredis`. `mssql` on its `msnodesqlv8` driver (`mssql/msnodesqlv8`) isn't covered. Database versions come for free from `pg`, `mysql2` and `tedious` (nothing is queried); postgres.js and MongoDB don't report one. Wrap others with `obzerver.wrap()` or `obzerver.span()`.
- Drizzle on postgres.js 4 isn't labelled Drizzle (postgres.js 4 starts its queries after Drizzle's code has returned); the queries are recorded all the same.
