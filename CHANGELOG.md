# Changelog

Every release is tagged in git (`v0.1.0`, `v0.2.0`, …), and all packages in the repo share one version number.

## v0.33.4

Vulnerable packages for Python, Java, .NET and Go.

### Added
- **Apps on OpenTelemetry are checked too,** from an SBOM: a list of what is in an app or its image, which one step in CI sends for each version (`POST /v1/sbom?service=…&version=…`, with an ingest key). CycloneDX or SPDX as JSON, from Syft, Trivy, docker buildx or a CycloneDX plugin.
- **Only what runs counts:** a version's packages are listed while that version is running, so a fix clears its row when it is live. A running version without an SBOM is named, and never counted as safe.
- **Per language:** the version that fixes each package, in that language's own version order, the command to run and a prompt for your AI editor. PyPI, Maven, NuGet and Go records that repeat a GitHub advisory are listed once.
- **Who brings a package in,** when the SBOM says.
- **How to check it** in Security → Vulnerabilities, a **Fix with AI** button in Simple mode, and the CI step in Connect an app.

### Changed
- The first SBOM of an app is one alert with a summary, like a project's first check.
- `/api/vulnerabilities` gives each package an `id` (`pypi:requests`; for npm it is the name), and `status` and `issue` take that id as `name`.
- After the update, each stored advisory is read from OSV.dev once more.

System packages of an image (Debian, Alpine) aren't checked. Ruby, PHP and Rust aren't either.

## v0.33.3

Security in Simple mode, and no "all good" about what can't be seen.

### Added
- **Security in Simple mode:** "Is my app safe?", answered with three questions (is someone attacking me, am I leaking passwords or keys, am I using anything unsafe) and one button for each thing to fix. One prompt updates every package, and **Done** clears what you handled until it happens again.
- **Apps where password guessing can't be seen are named,** in Security and in Simple mode, with how to fix it. These are apps whose sign-ins come without the visitor's address, as FastAPI and Flask on OpenTelemetry do by default.
- **`OTEL_SEMCONV_STABILITY_OPT_IN=http`** in the Python steps of Connect an app, so new apps send that address.

### Changed
- When someone is guessing passwords on an app that doesn't report which account was tried, Security says it can't tell whether anyone got in. It used to say "no one got in".
- For apps on OpenTelemetry, a sign-in from a private address (10.x, 192.168.x) is taken for the proxy in front of the app and doesn't count as one attacker.
- Vulnerabilities: what a vulnerability is about takes up to two lines instead of being cut at one, with "exploit" at its end, and long versions (`15.0.0-canary.123`) no longer run over it.
- `list_attacks` in the MCP server returns `{ attacks, signInsNotSeen }` instead of a list.

## v0.33.2

Known vulnerabilities in what your apps run.

### Added
- **A Vulnerabilities tab in Security:** the packages running instances have loaded that have a known vulnerability, one row per package to upgrade, with the version that fixes every advisory about it, the apps it runs in and how it got in (`shop-api › express › path-to-regexp`). Grouped by severity, public exploits first, with CVE, CWE and CVSS score. A row goes away when no running instance loads the old version.
- **The Node.js version too:** Node.js's own advisories for the platform it runs on, and lines past their end of life. Skipped on Bun, whose Node.js version is only for compatibility.
- **Off until you turn it on,** in Security or on the Connect page once an app reports: the server then asks OSV.dev about names and versions of public packages, and nothing else. `OBZERVER_VULNERABILITIES=off` keeps it off for good, `on` turns it on in every project, and `OBZERVER_OSV_URL` points it at a mirror.
- **When OSV.dev can't be reached,** the page says so and why, and keeps what it knew.
- **The "Known vulnerability" alert and an issue** for each new critical or high one. The first check is a single alert with a summary, and opens no issues.
- **Fix with AI** on a package, and the command to run.
- **`packages` option in `@obzerver/node`** (on by default; `OBZERVER_PACKAGES=off`): names and versions of the packages the process has loaded. Nothing is added to a request. Private packages are left out.
- **`list_vulnerabilities`** in the MCP server and Ask Obzeri.

### Changed
- An issue opened for a secret leak links back to the leak.

Apps need `@obzerver/node` 0.33.2. Packages bundled into a build (Next.js, esbuild) don't show. Apps on OpenTelemetry or an older SDK aren't covered, and the page names them.

## v0.33.1

Attacks seen in your traffic.

### Added
- **A Security page** (Diagnose → Security) with attacks found in the requests apps already report, one row per attacker, with what they tried, whether it worked and what to do:
  - **Sign-in attacks:** 10 failed sign-ins in 10 minutes from one address, or on one account from several; critical when one of the accounts that were tried then signs in.
  - **Scanners** probing for private files (`/.env`, `/.git/config`) or other software (`/wp-login.php`); critical only when a private file was really served.
  - **Suspicious input:** SQL, script, path traversal, shell commands and more in query strings and paths (bodies when they are recorded); critical when it broke a query in the database, shown with the query.
- **The "Attack on an app" alert**, in every project: sign-in attacks and anything that got somewhere, once per attack and again if it gets worse. Scanners and stray input stay on the page unless you ask for every attack. In Simple mode: "Someone attacks my app".
- **`security` option in `@obzerver/node`:** `signInRoutes`, `trustProxy` and `clientAddress`.
- **`list_attacks`** in the MCP server and Ask Obzeri.

### Changed
- **Secret leaks moved into Security**, as its own tab, so the sidebar has one security item with one badge. Old `/secrets` links still work.
- **The SDK sends the caller's address** with sign-ins, probes and suspicious input only. It is stored with failed sign-ins and attacks, never with the request, and goes with your raw data. `security: { clientAddress: false }` turns it off.

Apps need `@obzerver/node` 0.33.1 for addresses and accounts; apps on OpenTelemetry and older SDKs get what their data allows.

## v0.33.0

Hardening Obzerver itself.

### Added
- **Stored credentials are encrypted.** Issue tracker tokens, Slack and webhook URLs, the SMTP address, the AI key, sign-in client secrets, provider billing keys and SQL Server passwords (Plus) are encrypted in the database with AES-256-GCM. A new server generates its key on first start (`encryption.key`, next to the database: back it up too); set `OBZERVER_ENCRYPTION_KEY` to use your own and keep it elsewhere.
- **Servers from before 0.33.0 don't change** until you set a key or `OBZERVER_ENCRYPTION_KEY=auto`; what is already stored is then encrypted too. Until then the server says at start that they are plain text.
- **The key can be changed:** every value stores the id of its key, and `OBZERVER_ENCRYPTION_KEY_PREVIOUS` opens the old values for one start while they are rewritten. `OBZERVER_ENCRYPTION_KEY=off` turns encryption off.
- **`obzerver encryption`** says whether credentials are encrypted and with which key; `obzerver encryption forget` clears the ones whose key is lost.
- **A content security policy and security headers.** The dashboard runs only its own scripts, talks only to its own server and can't be framed. Public status pages run no scripts and can still be embedded. HTTPS is enforced when `OBZERVER_PUBLIC_URL` is `https://`.
- **SECURITY.md**: how to report a vulnerability.

### Changed
- **With encrypted credentials and a missing or wrong key, the server doesn't start** and says which key it needs, so nothing is overwritten.
- **The dashboard can no longer be shown inside a frame** on another site.

### Fixed
- **The empty dashboard suggested `npx obzerver seed`**, a package name that isn't ours on npm. It now says `npx @obzerver/server seed`.

### Security
- `minimatch` updated (GHSA-p9q2-3w37-w9wr, a moderate denial of service in a dependency of the server).

## v0.32.15

Status pages that don't start empty.

### Added
- **A new status page starts with a component for each application** that served requests in the last 24 hours, named readably (`shop-api` → Shop API) and degraded above twice its usual p95.
- **Suggested from your applications** in the page editor: each application's busiest routes, and applications not on the page yet, each with Add. A published page never changes by itself; new applications only show up here.
- **Add from my applications** on a page with no components.

## v0.32.14

Releases named by your version.

### Changed
- **A release is named by the `version` in package.json before any commit.** With no `serviceVersion` and no `OBZERVER_VERSION`, a dev machine or a CI deploy showed the checked-out commit (`7d8495a344f4`) instead of `1.2.5`. The order is now `serviceVersion`, `OBZERVER_VERSION`, package.json `version`, then a CI commit, the commit in `.git` and a container revision. Deploys of the same version count as one release; to tell them apart, pass the commit yourself (`serviceVersion: process.env.GIT_SHA`).

### Added
- **A warning when `serviceVersion` is passed but empty**, as with `npm_package_version` outside `npm run`: the log says which version is used instead and where it came from.

## v0.32.13

Next.js 15.5 works too.

### Fixed
- **Pages with a dynamic route were named by their path on Next.js 15** (`GET /orders/42`, `GET /orders/7`), so every id became a route of its own. They are named by their route again (`GET /orders/[id]`).
- **Errors on Next.js 15 pointed at the built file** under `.next/server` instead of the line in your source. Stack frames still in a built file are now mapped through the source map next to it, in any bundled Node.js app.

### Docs
- **What works on Next.js 15.5** in the Next.js guide: route names, server actions, tRPC, errors with their source line, ISR and Next.js's own files do; middleware steps (Edge in 15), data-cache hits and `unstable_cache`/`'use cache'` lookups don't.

## v0.32.12

### Added
- **Supabase calls are recorded as queries.** A `supabase-js` read or write shows in the waterfall and on Queries as its table and operation (`events.select`, `events.upsert`, `nearby.rpc`) with its filters but not their values (`events.select?select=*&id=eq.?`), the rows returned and, when it fails, the status and PostgREST's code (`406`, `PGRST116`). `instrument: { supabase: false }` records them as plain HTTP calls again.

### Changed
- **A trace's Request details card shows who made the request:** User and Tenant rows before Status (each opening its page, "—" when unknown), instead of the user id in the line under the title. The card's title no longer repeats the method and path shown above it.

### Fixed
- **Calls through a `fetch` copied before Obzerver started were missing.** supabase-js copies `fetch` in `createClient()`, so a client created before Obzerver made calls the waterfall didn't show. Calls through Node.js's own `fetch` are now recorded whichever is created first, and so are requests made with the `undici` package.
- **A 500 with no thrown error didn't reach Errors.** When a handler logs an error and answers 5xx itself, as with clients that return `{ error }` instead of throwing, the last error it logged is now reported, with the line that logged it. Alerts on new errors see it too.

## v0.32.11

### Fixed
- **History and New sat below their icons in Ask Obzeri's header** on computers without the Inter font (most Macs and Windows PCs): the labels were nudged into place for one font only. They are now centred on their icons by the letters themselves, in any font.

## v0.32.10

Ask Obzeri keeps your chats.

### Added
- **History in Ask Obzeri.** New chat no longer throws the current one away: your last 10 chats in each project are kept, grouped by day (Today, Yesterday, Previous 7 days, then by month), each with how long ago it was used and its last message. Click one to go back to it; delete one from its row. They stay in your browser, per user and project, and aren't sent anywhere. A chat still answering shows a spinner.
- **Chats named after where they started.** Asked from an anomaly, it's named after the anomaly and its time ("POST /cart/items is slower than usual, 14:20") and opens a chat of its own; from an investigation or a forecast, after its title; otherwise after its first question. The name shows under "Ask Obzeri".

### Changed
- **A question asked while Obzeri is still answering waits its turn** instead of being dropped, shown as "next" with a ✕ to cancel it.
- **History and New have labels** next to their icons in the panel's header (icons only on a phone), and the header's buttons take less room, so a chat's name has more space.

## v0.32.9

A responsive dashboard under load.

### Fixed
- **A batch sent again after a timeout could be counted twice.** When the server was slow to answer, the SDK gave up, sent the batch again, and the server stored both copies. Each batch now has an id, kept when it's sent again, and the server stores and meters it once. Apps on an older SDK send no id and behave as before.
- **Anomaly detection no longer runs on the server's event loop.** Looking for anomalies (an hour of every operation, every minute) and working out an anomaly's investigation for its alert now run in the read worker, so they can't hold up ingest, `/healthz` or the dashboard.

### Changed
- **Requests loads faster under load.** Each route's database share came from a second pass over every request in the window; it now comes from the rows the page reads anyway, with the same numbers.
- **Numbers roll into place 20% faster.** The first digit lands after 1.28 s instead of 1.6 s, and the rest follow sooner.

At 25 batches/s (about 6,300 events/s) for 4 minutes with two people on the dashboard, two runs each:

| | 0.32.8 | 0.32.9 |
|---|---|---|
| Ingest p95 | 806 ms, 240 ms | 146 ms, 84 ms |
| "Busy, retry later" | 29, 28 | 0, 0 |
| Requests page p95 | 2.18 s, 1.42 s | 279 ms, 432 ms |
| Errors page p95 | 637 ms, 480 ms | 39 ms, 64 ms |
| `/healthz` p99 | 509 ms, 123 ms | 89 ms, 60 ms |

## v0.32.8

### Fixed
- **The server could freeze for minutes when it investigated an anomaly on a busy app.** Looking for a scheduled job that ran on two instances compared every job run with every other one, on the event loop: until it was done, ingest, `/healthz` and the dashboard didn't answer. It is one pass now, with the same results. At 25 batches/s for 7 to 8 minutes, 0.32.7 stopped answering for about 160 s and thousands of batches timed out; with the fix none did.

### Changed
- **Logs:** the gap under the subtitle is the same as on the other pages; the chart used to sit right against it.
- Page titles sit 4px higher, in Simple and Advanced.

## v0.32.7

tRPC, with no setup.

### Added
- **tRPC procedures by name** (`QUERY user.byId`, `MUTATION post.create`), in their own tab on Requests, for tRPC 10 and 11 on Express, Fastify, the standalone server and Next.js route handlers. In Next.js every procedure used to be one route (`GET /api/trpc/[trpc]`). A batch (`httpBatchLink`, `httpBatchStreamLink`) is one request per procedure, each ending with its own procedure and carrying its own input. What a procedure throws reaches Errors with the app's stack: `INTERNAL_SERVER_ERROR` fails the request, `BAD_REQUEST`, `NOT_FOUND`, `UNAUTHORIZED` and the other client codes are handled. Procedures called on the server (`createCaller`, a server component) are steps of the request that called them. `withObzerver()` keeps `@trpc/server` out of the Next.js server bundle so the SDK can reach it. [docs/trpc.md](docs/trpc.md)
- The demo storefront calls a tRPC API from its account and cart screens, most calls batched, with a missing order (NOT_FOUND) and one order that throws.

### Changed
- **Requests shows a tab only for what an app uses:** server actions, tRPC, GraphQL and gRPC, when an app in view reports it (the SDK does as soon as it loads it) or has calls in the window. An app with only HTTP routes has no tab row. "tRPC" and "GraphQL" are among an app's frameworks.
- **Chart legends** name just the kind (OK, Rejected, Failed); what each covers (BAD_REQUEST, NOT_FOUND…) is behind an (i).
- A procedure's page and its calls say "tRPC procedure" ("Compared with this procedure"); GraphQL operations and server actions say what they are, not "HTTP route".
- The tab row's icons, labels and counts sit on one centre line.
- Docs: the Plus marker is our own badge (`docs/brand/plus.svg`), not shields.io.

## v0.32.6

Which record behind a route.

### Added
- **Paths**, a tab on every HTTP route with more than one real path: the requests behind it, **by the value of each param** (`/products/[id]` by `id`; `/orgs/:org/projects/:id` by `org` and by `id`, so a slow org spread over all its projects still shows), or by path on a catch-all. Each value with its calls, p95, failures, time in the database and, on Next.js, the page cache; values seen fewer than 20 times are one row, with *show all*. One value that takes far more of the time or the failures than its share of the calls is called out: *"One id stands out: `329` is 4% of the calls but 44% of the time, and all 9 failures"*. From the raw requests (7 days by default); nothing to set up. [docs/paths.md](docs/paths.md)
- **Node.js in one command** on Connect an app, above the steps: `npx @obzerver/node init --url <server>`, with `--key` when a key was just created there. It installs @obzerver/node, adds one import line as the first line of the entry file (so it isn't zero-code) and writes `.env`.
- The demo storefront has an archived product whose page works out a notice on every request, cached page or not, and fails now and then.

### Changed
- **A route's page has tabs:** Overview (charts, Next.js, where the time goes, errors), Executions, Who called and Paths, with the count on each and the tab kept in the URL. The header, its numbers, an anomaly, the usual numbers, 429s and loops stay above the tabs. Overview's last lines point to Paths or Who called when one of them found something (a tenant or user with 30% of the calls, half the failures, or twice the route's p95), and say nothing otherwise.
- **Connect an app keeps its tabs in the address:** `?lang=python&framework=django`, so a link opens the same steps and Back goes to the previous choice. The default (Node.js, Express) needs nothing in the address; an unknown value falls back to the default and is dropped from the address.
- **Docker image** at `ghcr.io/obzerver-io/obzerver`; `docker-compose.yml` runs `latest` unless `OBZERVER_VERSION` pins one.
- **README** written for people using Obzerver: no release numbers on features, no contributor sections, the live demo at [obzerver-demo.onrender.com](https://obzerver-demo.onrender.com/).

## v0.32.5

### Security
- **cron-parser 5.10.7** (Dependabot #87, medium: a crafted cron expression could exhaust memory). It came in through BullMQ 5, used only by the SDK's own tests and the example app, so it was never in the published `@obzerver/node` or the Docker image. Both now use **BullMQ 6.9**. The SDK's BullMQ instrumentation is unchanged and tested against 6.9 with a real Redis; apps on BullMQ 3 to 5 are covered as before.

## v0.32.4

The rest of Next.js's caches.

### Added
- **`unstable_cache` and `'use cache'`:** each call is a **Next.js cache** lookup that hit or missed, next to the data cache's, inside the render that ran it. Named after the function: `'use cache' getFeatured` (from the build's manifest and the source), `unstable_cache getCategories`, or by its tags or route when the build minified the name. They count in the route's data-cache hit ratio and on Queries. A stale entry served while it refreshes is a hit; one past its expire time is a miss. Nothing to set up. [docs/nextjs.md](docs/nextjs.md#inside-a-request-0322)
- The demo storefront's home page uses both, and product pages cache their related products with `'use cache'`.

## v0.32.3

### Added
- **`http.queryValues: false`** keeps only the query string's shape in Request details: `page=number&q=string` instead of `page=2&q=lamp`, and a JSON value (tRPC's `input`) as its keys and types, as the body already is. For apps whose query strings carry emails, tokens or user input. By default the values are kept, as before; requests captured as failed or slow (`http.capture`) keep them either way, redacted.

### Fixed
- **A 404 the app sends itself is no longer `(unmatched)`.** On Express, a middleware mounted on a path that answers requests itself (tRPC's Express adapter, a CMS, a home-made router) and returns 404 was counted as "no route matched". It now keeps its path (`GET /trpc/user.byId`), with the rest of that procedure's calls. Only Express's own not-found, when nothing answered, stays `(unmatched)`. Found while testing a tRPC app.

## v0.32.2

Inside a Next.js request.

### Added
- **Render, data and middleware, apart.** `@obzerver/next` records the render of a page as a `render` step holding the queries and fetches it ran, so a page's time splits into middleware, render and data. Nothing to set up.
- **Next.js's data cache:** each fetch through it (`next: { revalidate }`, `force-cache`) is a lookup that hit or missed, shown on Queries as **Next.js cache** with its hit ratio. A hit makes no network call; `no-store` fetches stay plain fetches.
- **Next.js's page cache (ISR):** whether each page came from it (`x-nextjs-cache`), and stale pages regenerated in the background as jobs of their own (`revalidate /products/[id]`, queue `nextjs`), with their render, fetches, queries and failures.
- **Inside this Next.js route:** a card on a route's page with middleware, render and data (per request that rendered), the data-cache and page-cache hit ratios, and the background regenerations, linked to their job.
- The demo storefront's pages are ISR, with data-cache fetches and regenerations. [docs/nextjs.md](docs/nextjs.md#inside-a-request-0322).
- `@obzerver/node/adapter`: `run` (a step that what it runs lands inside), `job`, `mark`, and steps that can be dropped, made instant or take in the work beside them; `onRequestName` also gets the response.

## v0.32.1

Server actions get their own tab.

### Added
- **Requests → Server actions:** a tab next to HTTP, GraphQL and gRPC with every Next.js server action by name (`addToCart`, `checkout`, inline ones by their file): calls, latency, time in the database, failures, and charts of its own. Shown only when an app has server actions, so Express and Fastify apps don't get an empty tab. HTTP lists only pages, route handlers and other routes. `GET /api/operations?protocol=action` returns them.
- **The demo has a Next.js app:** `storefront` (Next.js 16.5.3 with Prisma), with pages, route handlers, server actions, middleware, a checkout that calls billing in the same trace, and two errors with their lines in `app/`. [docs/nextjs.md](docs/nextjs.md) has its screenshots.

### Changed
- **ACTION** is near-white, so it no longer looks like PATCH.

## v0.32.0

Next.js, with its own package: `@obzerver/next`.

### Added
- **`@obzerver/next`** for self-hosted Next.js (`next start`, standalone, Docker), on top of `@obzerver/node`. Two one-line changes: `export { register, onRequestError } from '@obzerver/next'` in `instrumentation.ts`, and `withObzerver()` around `next.config`.
  - **Routes as Next.js names them:** `GET /orders/[id]`, `GET /api/hello`, read from the spans Next.js reports through the OpenTelemetry API by a small tracer of its own (no OpenTelemetry SDK needed).
  - **Server actions by name:** `ACTION createOrder` instead of `POST /the-page`, from the `Next-Action` header and the build's server-reference manifest; inline actions by file and order. **ACTION** is a method on Requests, with its own color and filter.
  - **Middleware** (`proxy.ts`, `middleware.ts`) as a step of each request.
  - **Errors Next.js catches** (`onRequestError`) recorded on their request, with their route.
  - `withObzerver()` keeps the SDK out of the server bundle and turns on server source maps. Next.js's own files (`/_next/static`, `/_next/image`) aren't requests. The Edge runtime gets a no-op entry, so the build doesn't pull the Node SDK into it.
  - Tested end to end against a real Next.js 16 build.
- **Connect an app → Next.js → Self-hosted:** a step-by-step guide (install, environment, `instrumentation.ts`, `next.config`, users and tenants, build and run). **On Vercel** keeps the `@vercel/otel` route. [docs/nextjs.md](docs/nextjs.md).
- `@obzerver/node/adapter`: what a framework package needs from the SDK, and nothing more (like the plugin API).

### Changed
- **Stack lines mapped through a bundler's source map** (`../../app/page.tsx`, `webpack://app/./app/page.tsx`) point at the project's file and count as your code, for any bundled app; a framework's own sources stay outside it.

## v0.31.6

A cleaner Docker image.

### Changed
- **The image carries only what it runs.** npm, npx, yarn and corepack are removed from the runtime image: the server runs as `node dist/cli.js` and never calls them, and the base image ships them with their own dependencies (`tar`, `cross-spawn`, `sigstore`, `pacote`, `ip-address`…), which were about 55 of the 65 findings image scanners reported for 0.31.5, the one critical included. Dependencies are still installed in the build stage. Commands inside the container stay `node dist/cli.js …`.
- **Alpine's latest fixes** are applied when the image is built (`apk upgrade`), BusyBox's included.
- **`semver` 7.8.6** (through Fastify): fixes a ReDoS in range parsing.

The Plus image is built on this one, so it gets the same.

## v0.31.5

Let AI keep looking, when the rules find no cause.

### Added
- **Let AI keep looking** on an investigation that ends with no cause: one click, on Obzerver's AI connection (the one Ask Obzeri uses). The model picks up to 6 checks from seven written in code (a route before and during, its steps, one version/instance/tenant/user worse than the rest, new or growing errors, outbound hosts, the runtime, jobs); every answer comes from the data. Its conclusion shows only when it cites a check that found something and every number in it is in what it cites. Limits: 6 checks, 9 turns, 2 minutes; counted in Usage like Ask Obzeri. Kept with the incident and added to Copy investigation for AI. **Connect AI to keep looking** when there is no connection; off when the data holds text addressed to an AI.
- **Obzerver Plus:** run it on its own when an investigation with no cause is opened (Integrations → Ask Obzeri), off by default.

### Fixed
- `npm test` now runs the investigation tests added in 0.31.2–0.31.4 (deeper paths, forecast investigations).

## v0.31.4

Investigate a forecast before it happens.

### Added
- **Investigate on Forming cards** (`/forecasts/<id>/investigate`): questions by rules in code, each answer deciding the next. Memory: one instance or all, since which release, which route it grows with. Connection pool: who holds the connections, since which release, or more calls. Job backlog: more jobs, fewer workers or slower jobs, then which job and since which release. AI budget: who spends it faster, more calls or dearer calls (and a move to another model), since when. .NET thread pool: since which release, which route the queue follows. Errors: which route throws it, since which release.
- **The likely cause on the card itself**, so the Forming tab says why before you open anything.
- **Fix with AI on forecast cards** when the answer points at a route or a job: the conclusion, evidence, what was ruled out and what to look for. Withheld when the data holds text addressed to an AI.
- `GET /api/forecasts/<id>/investigation` and the `get_forecast_investigation` MCP tool (44 tools with Plus).

## v0.31.3

The investigation goes deeper in five more places.

### Added
- **Pool waits → who holds the connections:** the route with the most connection time per request × rate and its share of the total, then since which release it holds them longer, or how much more often it runs. *"GET /reports holds a database connection 4.2 s per request (200 ms before), 68% of all connection time: the pool runs out."*
- **One tenant or user flooding the system:** whose share of calls jumped, on which route, and whether it is nearly all one user.
- **A scheduled job running twice:** the same job starting on two instances within a minute, since the newer instance came up.
- **A slower AI provider:** slower everywhere (the provider, with rate-limit hits) or only in this route (and whether it sends more input tokens).
- **A starved .NET thread pool:** work waiting for a thread, and since which release.

### Changed
- The investigation also goes deeper when the seven checks stop at "more traffic", which, like "the database", names a place, not a cause.

## v0.31.2

The investigation goes deeper: when the seven checks leave no clear cause, it follows the strongest finding.

### Added
- **Went deeper** on the investigation page, right under the verdict. Rules in code, no AI, at most 8 steps; each answer decides the next question and is a numbered fact; no data means "no data", never a guess.
  - **The release:** is the version that served alongside it affected too? Hit alike → the release is ruled out (and its hypothesis says so); only the new one → confirmed.
  - **A slow query:** more calls per request, or slower calls? More calls → since which release (an N+1 a release brought in, or more data on the same code). Slower calls → only in this route, or everywhere it runs.
  - **SQL Server:** which kind of wait grew; for lock waits, who held the locks, which traced request it was (by its session id), and whether that route changed. *"POST /reports/export holds locks that block the others, and it runs 4× as often as before."*
  - It also runs when the seven checks stop at "the database", which names a place, not a cause.
  - A high-confidence conclusion becomes the verdict; *Copy investigation for AI* includes the path.

### Fixed
- Times like *36s ago* no longer break onto two lines in narrow columns.

## v0.31.1

Releases as an accordion, and tooltips in the right place.

### Changed
- **Releases:** one list across the page, one release open at a time, its details right under it: the comparison with the release before on the left, Evidence and *What changed in the code* on the right. Before, the details sat in a column beside a narrow list. Call names use the column's width, and the full name shows on hover.
- **On a phone:** each release on one line (*shop-api · 1d ago · 16.6k requests*), the comparison table scrolls inside its card, and each changed call gets its own line with its change and count under it.
- Card titles above a table have the same space above and below.

### Fixed
- **Tooltips landed in the wrong place** (rows below and to the right of what you hovered), since 0.30.1. The rise-in animation stayed in effect on every card after it finished, which moved anything fixed inside it. The animation now lets go when it ends, and tooltips render at the top of the page.

## v0.31.0

Breadcrumbs that follow the path you took.

### Changed
- **Breadcrumbs instead of a fixed back link:** every detail page (a route, a trace, an error, an issue, a query, an outbound call, a user, a tenant, sessions) shows the path you took to it, for example *Requests › GET /orders/:id › NotFoundError › Trace · GET /orders/:id*. Each crumb returns to that page as you left it, with its tab, filters and time range. Before, the back link always went to the section's list (*← Errors*), wherever you came from.
  - A menu item starts a new path; going back to a crumb cuts the path there.
  - A page opened from a link or a refresh starts from its section, as before.
  - On a phone, just *‹ the previous page*.

## v0.30.5

AI in Simple mode: what your app's LLM calls cost, whether they work, and what to do.

### Added
- **AI page in Simple mode:** a new *AI* item in Simple mode's sidebar, once the project makes LLM calls. It answers "Is my AI working?" in plain words: calls, the share that worked, how slow the slowest are and what they cost, each against the period before, with a bar of what the calls cost over time.
  - **What's wrong?** Failures grouped by kind and model: rate limits, a rejected API key, timeouts, too much text, the provider's own outages. Also spending heading past the month's budget, costs jumping, and answers getting slower.
  - **Where does the money go?** Cost by model, and by page or job when there is more than one, with each one's share and its change.
  - **This month so far:** spent, against the budget set in Obzerver Plus, and where the month ends at this pace.
  - **What should I do?** Steps for each problem, for example how to stay under a rate limit.
  - It shares the address of LLM calls (`/llm`), so switching to Advanced opens the full page.
- **Set a budget from Simple mode** <img src="docs/brand/plus.svg" alt="Plus" align="absmiddle">: the month card has *Set a budget* (one amount a month, in dollars), then *Change* and *Remove*. It is the same budget as Advanced → Usage → LLM budget. Without Plus, the card says budgets come with Plus.
- **LLM calls → Spend, redone:** *Spend this month* (spent so far day by day, where the month ends at this pace, and the budget line) next to *December so far* (the same card as Simple mode, with who is over their tenant or user budget). Budgets are set right on the card: monthly, per tenant and per user, with Change and Remove, instead of a jump to Usage. The old "This month" bar is gone.
- When all is well, the page says so warmly: *"Your AI is running smoothly"*, *"Every call answered, quickly, and December is on track to stay within its $100 budget."* When it isn't, the title is the plain verdict (*"Your AI is spending too fast"*) and the line under it says when (*"December's $49.00 budget runs out in 3–8 days"*).
- **Home:** one line for the AI calls under the health cards (calls, failed and cost), opening the AI page.
- **Alerts:** *AI calls start failing* (more than 5% of LLM calls in 15 minutes), next to *LLM costs spike*, once the project makes LLM calls.

## v0.30.4

Runtime forecasts: .NET thread pools, errors that keep growing, and Obzerver's own disk. And the demo loads faster.

### Added
- **.NET thread pool:** an instance whose thread pool keeps more and more work waiting for a thread, heading to 100 (starvation, when requests hang for seconds). For example: *"reports-api will starve its .NET thread pool in 5–8 h"*. Busy-hour bursts that empty again don't count.
- **Growing error:** an open error that happens twice as often every few hours (up to a day), heading past 100 an hour. For example: *"TypeError in POST /checkout will happen 100 times an hour in 9–12 h"*. It links to the error, so it can be fixed while it's still rare. Errors less than 3 hours old are left to the "new error" alert.
- **Obzerver's disk:** the disk under Obzerver's own database filling up, sampled every 15 minutes, heading to 2% of the disk or 500 MB left. It links to data retention.
- All three work like the other forecasts: the range, where it started, Simple mode, alerts, Ask Obzeri and `list_forecasts`.
- **Forming** shows its cards in two columns on wide screens.
- A forecast whose range is open-ended ("in 1 h or later") is "possible" at most, so it is shown but not sent as an alert.
- **Logs:** every line opens, like NestJS Observe: the whole message, its attributes, the exact date and time, the app and instance, and *Show trace*. The time shows milliseconds, and the context in brackets has its own column, so messages line up. *See trace →* at the end of the line is gone.
- **The demo:** reports-api (.NET) blocks on async code more and more, so its thread pool queue builds up.

### Changed
- **The demo loads faster:** about 25% (33 s → 25 s on a slow 2-core machine, 24 s → 19 s on a faster one). Replaying forecasts over the demo's day checks only what changes over it (memory, connection pools, job queues, thread pools) every 20 minutes, then everything at the end. The forecasts are the same, in 2 s instead of 8. Anomalies are still replayed every 5 minutes: coarser steps lost short anomalies.

## v0.30.3

Business forecasts: job queues falling behind, and LLM budgets running out.

### Added
- **Job backlog:** a job queue whose jobs wait longer and longer before they start, heading past 15 minutes (when emails, invoices and exports arrive late). The forecast uses each queue's wait from the jobs themselves (BullMQ and others that report it); scheduled jobs aren't queued, so they're left out. For example: *"shop-worker's invoices queue will make jobs wait over 15 minutes in 1–2 h"*. It links to Jobs.
- <img src="docs/brand/plus.svg" alt="Plus" align="absmiddle"> **LLM budget:** this month's LLM spend heading past the budget set in Obzerver Plus (the project's, and any one tenant's or user's) before the month ends. It uses the pace of the last day, with the last 6 hours and the month so far setting the range, and the billed cost where the providers have reported. For example: *"This month's LLM budget ($46.00) will be used up in 3–8 days"*. It links to LLM calls → Spend.
- Both work like the other forecasts: forming, came true or went away, the range, where it started, Simple mode, alerts (the *Forecasts* rule can be narrowed to them), Ask Obzeri and `list_forecasts`.
- **The demo:** the invoices queue falls behind (about 2 minutes more wait each hour), and Plus's demo sets a monthly LLM budget that the demo's pace passes in a few days.

## v0.30.2

Forecasts say when as a range, and which release it started with.

### Added
- **When, as a range:** each forecast gives the earliest and latest time it could happen ("in 3–4 h"), from how much its trend's slope varies, rounded outward so the range holds both. When the slowest plausible rate isn't rising at all, it says "or later". The card's chart marks the range on the limit line, and the tooltip gives the exact times.
- **Where it started:** each forecast names the release it started with, for example *"Started with 2.1.0. It began to grow right after 2.1.0 was deployed; 2.0.9 didn't."* Or it says it didn't start with one, for example *"Not with a release: it began to spend faster at 06:42 UTC, and 0.9.0 has run since…"*. For memory, the version before is checked too, and a leak that comes back after each restart is called that. The card links to Releases, and Ask Obzeri and `list_forecasts` say it too.
- <img src="docs/brand/plus.svg" alt="Plus" align="absmiddle"> **Within its range:** the accuracy record counts how many forecasts came true inside the range they first gave.

### Changed
- **SLO forecasts** also need the last hour to be burning too fast: a burst that is already over no longer forecasts (fewer false alarms).
- **The demo:** billing 2.1.0 was deployed 4 hours before shop-api 1.5.0 and brought the memory leak; 2.0.9 before it didn't leak.

## v0.30.1

### Added
- **Motion:** cards fade in and rise a little, one after another; chart lines and areas fill from left to right and bars grow from the bottom; numbers roll into place like an odometer, their digits landing one after another from the left (in 0.93 the 9, then the 3). It plays once, when something appears: live refreshes don't replay it, and a number that changes rolls from its old value to the new one. Off when the system is set to reduce motion.

### Fixed
- **Rolling numbers:** digits sit in whole pixels, so a number's digits, commas, dots and units line up exactly (they could land a pixel apart).

- **Anomalies:** the tabs (*Unusual now* / *Forming*) no longer jump when switching. The header keeps the same height on both tabs.

## v0.30.0

Forecasts: what will break before it does.

### Added
- **Forecasts** ([docs/forecasts.md](docs/forecasts.md)). Every 5 minutes Obzerver checks what is heading for a limit and when it gets there:
  - **Out of memory**: an instance's memory climbing toward its heap limit or its container's memory limit. It is read from the floor under garbage collection's sawtooth, so normal GC isn't growth, and a restart starts it over.
  - **Connection pool saturation**: waits for a database connection getting longer, toward a second.
  - **SLO budget runs out**: the error budget spent faster than the SLO allows, over both the last 6 hours and the last day.
  - **CPU capacity**: an app's busiest hours using more of its CPU day after day, toward 90%.

  Each forecast is a robust straight-line trend (Theil–Sen) projected to the limit. It is made only when the trend is steady and fits, with enough history behind it. Each one says when, how sure it is (*likely* or *possible*) and why. With too little data it says so instead of guessing, for example *"20 min of steady memory data so far; needs 1 hour"* or *"no memory limit known"*.
- A forecast forms after 2 checks in a row and ends as **came true** (the limit was reached, or the instance was killed near it), **went away** (the trend stopped) or **dismissed** (hidden for 24 hours). If an anomaly opened for the same thing, it is linked.
- **Anomalies → Forming**, a tab next to *Unusual now*. Each card shows the trend, the line to the limit, when, how sure, why and what to do, with Dismiss. Below the cards: the ones that ended, and what is watched (including what can't be forecast yet).
- **Simple mode**: *What's about to run out?* in plain words, and a likely forecast due within a day goes on the to-do list. Forecasts don't mark the app as broken.
- **A *Forecasts* alert rule** for every project, in the app by default. It notifies once, when a forecast is likely (70% or more) and due within 24 hours, and again when it ends. Both thresholds can be changed per rule, as can which kinds it covers.
- **MCP and Ask Obzeri**: `list_forecasts`. Ask *"Is anything about to run out?"*
- **The live demo and `obzerver seed`**: billing leaks memory toward its 512 MB container and is restarted near the limit every 7 hours. So there is always a forecast forming, and a record of ones that came true.
- <img src="docs/brand/plus.svg" alt="Plus" align="absmiddle"> **Forecast accuracy and history**: Obzerver Plus shows 90 days of ended forecasts and how accurate they were: how many came true vs went away, the median warning time, and how far the first estimate was off, per kind (`/api/forecasts/accuracy`, MCP `forecast_accuracy`). Free lists the last 7 days.

## v0.29.2

Dependency updates and security fixes, running Obzerver on Windows behind IIS, and a pool-wait fix.

### Security
- **nodemailer 7 → 10** (`^10.1.4`) and **@fastify/static 8 → 11**, the two packages the server ships with that had open advisories (up to high).
- In the test and development tools: mongodb 6 → 7 and mongoose 8 → 9, and fixed versions of `@graphql-tools/utils`, `tar`, `cross-spawn`, `glob` and `minimatch`. `npm audit` reports none.

### Added
- **[docs/windows.md](docs/windows.md):** the server on a Windows Server as a Windows service (WinSW), with IIS in front for the address and HTTPS (URL Rewrite and ARR, buffering and compression off so Live mode and Ask Obzeri stream, 100 MB requests for OTLP). Ready files in `deploy/windows/`: `web.config` and `obzerver-service.xml`.
- **CI on Windows:** every change now runs the server's tests on `windows-latest`, then starts the server with demo data and checks its health and dashboard, as the service runs it.

### Changed
- Every other dependency moved to its latest release in the same major version: fastify 5.12.9, react-router 7.18.7, the Radix components, recharts 2.15.4, vite, msw, TypeScript 5.9.3, Apollo, mercurius, bullmq, cron, ioredis, and the AI SDKs the LLM plugin works with (OpenAI, Anthropic, Google, Bedrock, LangChain, Mastra, OpenAI Agents).
- Major upgrades with breaking changes are left for later releases: TypeScript 7, recharts 3, lucide-react 1, msw 3, graphql 17 and Apollo 6, bullmq 6, ioredis 6, and OpenTelemetry 3 in the tests.

### Fixed
- SMTP timeouts (10 s to connect and greet, 15 s idle) now apply: they were passed where nodemailer reads message defaults, so a slow mail server could hold a send for minutes.
- **Docker image:** the server couldn't start in the image (`Cannot find package '@fastify/static'`): npm kept the server's `@fastify/static` 11 under the server's folder, which the image didn't copy. The release check that should have caught it read "unhealthy" as healthy; it now prints the container's logs instead.
- **Connection pools (pg, mysql2):** a connection handed over at once from the idle ones is no longer timed, so a slow moment on the machine can't show up as a pool wait that never happened. This also made the mysql2 pool test fail now and then on a busy machine.

## v0.29.1

IIS, in Obzerver Plus.

### Added
- **IIS** (Plus; Runtime → IIS): Windows servers running IIS, from the OpenTelemetry Collector Contrib on each one. The setup is on the page and in [docs/iis.md](docs/iis.md).
  - **Application pools:** state (Running, Disabled…) and uptime on each server, with what happened to each pool in the window.
  - **Why pools restarted**, from WAS's events in the System log: recycles by reason (regular time interval, scheduled time, request limit, private or virtual memory limit, configuration change, on demand), crashes with the exit code, hangs, idle shutdowns, and pools disabled by rapid-fail protection.
  - **Sites:** requests, rejections, the request queue (now, at its longest, the oldest request's wait), connections and threads; requests and HTTP.sys 503s over time, with pool restarts marked.
  - **HTTP.sys errors** from the HTTPERR log: what IIS refused before any app saw it, grouped by status, reason and pool, with what each reason means (`QueueFull`, `AppOffline`, `ConnLimit`…), and the refused requests themselves.
  - Ask Obzeri and MCP clients get it through the `iis` tool.
  - The demo has a day of it: a memory leak that fills the queue until HTTP.sys answers 503 and the pool recycles on its memory limit, and a legacy pool that crashes five times until rapid-fail protection disables it.

### Changed
- OTLP metrics: the IIS receiver's site and pool, which it puts on the resource, become labels of its `iis.*` metrics.

## v0.29.0

Jira and Azure DevOps, in Obzerver Plus.

### Added
- **Jira** (Plus): connect with the site, your Atlassian email and an API token, then pick the project and the issue type.
  - Tickets carry the error, stack, affected users, release and a link back, in Jira's own markup.
  - Two-way, through your workflow: a ticket in a *Done* status starts fix verification here. A *Won't Do*, *Duplicate* or *Cannot Reproduce* resolution closes the issue without verifying. Resolving here moves the ticket to done; a fix that didn't hold moves it back, with the evidence as a comment.
- **Azure DevOps** (Plus): connect with the organization (or any `dev.azure.com` URL) and a personal access token, then pick the project and the work item type (Bug, Issue, Task…).
  - Work items get the same context as HTML, in Repro Steps too for a Bug, and are tagged `obzerver`.
  - States are read by their category, so Agile, Scrum, Basic, CMMI and custom processes all work: *Resolved* and *Closed* count as done, *Removed* as dropped.
- Both sync by polling (behind a firewall too), can open tickets for alert-opened issues automatically, and can be set with environment variables (`OBZERVER_JIRA_*`, `OBZERVER_AZURE_DEVOPS_*`).
- **In Free**, Integrations lists Jira and Azure DevOps with a Plus tag: their page says what they do and leads to Settings → Plus. Connecting them answers `402`; disconnecting always works.

## v0.28.4

Phones, screen by screen.

### Changed
- **Tables on phones keep their columns and scroll in their own box, sideways and up and down,** with the header row and the first column pinned, so you always see which row and which column you're on. They don't squeeze any more, and they don't widen the page.
- **Log lines** (Logs, Simple's Logs, a trace's logs): the message gets a line of its own, full width. It used to be squeezed to a character per line.
- **The waterfall** scrolls sideways on a phone instead of cutting off its columns.
- **An error's page:** the actions (Investigate, Create issue, Resolve) go under the title instead of squeezing it to a word per line. The same goes for a user's page.
- **Simple's releases:** the card's icon makes room for the verdict on a phone.

## v0.28.3

The dashboard on phones and tablets.

### Changed
- **Below 1024px wide** (phones, tablets, a narrow window), the dashboard works the way NestJS Observe's does:
  - A compact header: the logo, the Simple/Advanced switch, search (Advanced), Ask Obzeri and a menu button.
  - The sidebar becomes a drawer under the header, with a dark overlay. It's full width on phones, and closes when you pick a page, tap outside or press Escape.
  - What the page shows (environment, app, tenant, time range) gets a row of its own that scrolls sideways.
  - Connect an app, Live/Paused and Settings move into the drawer.
  - Ask Obzeri takes the whole screen.
- **Pages fit the screen:** less padding; page and card headers put their actions and legends under the title; segmented controls, tab strips and wide tables scroll sideways inside their card instead of widening the page.
- Above 1024px nothing changes.

## v0.28.2

The audit log, in Obzerver Plus.

### Added
- **The audit log** (Plus; Settings → Activity becomes *Audit log*):
  - Every change, sign-in and failed sign-in: who, when, in which project, from which address.
  - Search any text, and filter by kind (changes, sign-ins, failed sign-ins), person, project and time range; older entries page by page.
  - Export what you filtered as CSV or JSON, at most 100,000 entries. Cells are made safe to open in a spreadsheet, and each export is itself written down.
  - Kept 90 days to 3 years, a year by default. If the license ends, nothing kept is deleted.
  - `GET /api/audit`, `GET /api/audit/export`, `PUT /api/audit/settings` (owners and admins).
- **Activity (Free) records sign-ins too:** signing in (and how: a password, Google, an invite…), signing out, and failed sign-ins by the email tried, each with the address it came from. Settings → Activity shows them with the rest of the last 7 days.

## v0.28.1

What is only in Plus moves into Obzerver Plus. Free keeps the whole loop for one team.

### Changed
- **Moved into the `@obzerver/plus` package** (and gone from this repository):
  - **The SQL Server collector:** blocking, deadlocks, wait stats. Free keeps the SQL Server queries from your traces.
  - **LLM billing and budgets:** provider billing sync, billed vs estimated, monthly, per-tenant and per-user budgets. Free keeps every call with its tokens and estimated cost (and uses stored bills where they exist).
  - **Tenant pages.** In Free, a tenant's name opens the dashboard narrowed to that tenant.
  - **Sign-in with any OpenID Connect provider, and joining by email domain.** Google, Microsoft and GitHub stay free.
  - **Two-way ticket sync:** polling, GitHub and Linear webhooks, closing and reopening tickets, verification results on the ticket. Creating a ticket from an issue stays free.
- **Need a Plus license in the server:**
  - A different role per project. Roles per project set before stay in force, and any can be put back to the default.
  - AI governance: a daily share of Ask Obzeri per person, and use by person. Use is still counted.
  - Your own redaction field names and patterns. The built-in rules always apply, switching personal data on or off stays free, and rules added before keep applying (and can be removed).
- Without a license, Plus's pages and routes answer `402` and say so, its MCP tools aren't offered, and its background work stops. Nothing is deleted.
- **The dashboard** shows Plus features only where Plus is on, with a **Plus** tag on each.
- **Two live demos:** the Free demo shows nothing of Plus; the Plus demo (built with the Plus package's source, `OBZERVER_PLUS_DIR`) shows everything with Plus tags. The Pages workflow builds the Plus demo at `/plus/` when the `OBZERVER_PLUS_TOKEN` secret is set.
- `tedious` is no longer a dependency of the server (the collector brings it).

### Added
- Server features can come from the Plus package: their routes, permissions, MCP tools, background work, read-worker modules, demo data, and hooks when an issue is resolved or a fix is verified.

### Fixed
- Several servers in one process (as in tests) each get the Plus features, not only the first.

## v0.28.0

Obzerver Free and Obzerver Plus: the license, and Free's limits.

### Added
- **Obzerver Plus:**
  - Plus is the `@obzerver/plus` package (a separate, private repository) installed next to the server, plus a signed license (Ed25519).
  - The server finds the package on its own, or at `OBZERVER_PLUS_MODULE`.
  - The license goes in Settings → Plus (owners), `OBZERVER_LICENSE` or `OBZERVER_LICENSE_FILE`.
  - It's checked on the server, with nothing sent anywhere.
  - A license without the package, or the package without a license, does nothing, and Settings → Plus says why.
- **Settings → Plus:** the plan, who it's licensed to and until when, how much of each limit is used, and what Plus adds.
- **Free's limits:**
  - 10 accounts (pending invites count), 3 projects, 1 SLO and 1 status page per project.
  - 30 days of history and baselines (four of each weekday, so anomaly detection still has its baselines).
  - *Powered by Obzerver* on public status pages; Plus hides it.
  - Past a limit, the dashboard and API say so (`402`) and what lifts it. Nothing that exists is deleted or turned off.
- **Activity:** adding and removing the license are recorded.
- **The live demo runs with no limits**, to show what Obzerver can do.
- `docs/plus.md`: how Plus works, and what moves to it in 0.28.1.

## v0.27.4

Per person: your own MCP tokens, who did what, and Ask Obzeri per person.

### Added
- **Personal MCP tokens** (Account → MCP tokens):
  - Each person makes their own tokens for Claude Code, Cursor or any MCP client.
  - A token acts as its person, with their role, in the projects they can see (`?project=` on the MCP URL).
  - It stops when the account is disabled or removed, or the token is revoked.
  - Each token shows when and in which project it was last used.
  - The project's shared token still works; Integrations → MCP server now points to personal ones.
- **Who did what:**
  - Every change by a signed-in person is recorded with who, when, which project, and what in words. Refused and failed requests aren't recorded.
  - Errors, secret leaks and issues show *Resolved by Dana Levi · 2h ago*.
  - **Settings → Activity** (owners and admins): the last 7 days, by day, filtered by person or project.
  - Kept 90 days.
- **Ask Obzeri per person:**
  - Usage → Ask Obzeri lists questions, tokens and cost per person this month.
  - An optional **daily share per person**: past it, that person waits for 00:00 UTC while others keep asking.
- The Ask Obzeri conversation in a tab is cleared on sign-out.

### Changed
- **Account no longer lists sign-in providers** to connect or disconnect. A provider is connected by signing in with it, and an account made through one can still set a password on Account.

## v0.27.3

Sign in with Google, Microsoft, GitHub or any OpenID Connect provider.

### Added
- **Settings → Sign-in → Auth providers** (owners and admins):
  - Add Google, Microsoft, GitHub, or any OIDC provider by issuer URL (Okta, Auth0, Keycloak, Authentik…).
  - Each shows its redirect URL to copy, and steps for where to make the client ID and secret.
  - A provider can be turned off without removing it.
  - Without https, a warning says to set `OBZERVER_PUBLIC_URL`.
- **"Continue with …" on the sign-in page**, above email and password: white buttons with the provider's logo, read from `public/logos/` (`google.svg`, `microsoft.svg`, `github.svg`; drop in each company's official asset).
- **Who gets in:** someone who connected that provider before, an account with the same *confirmed* email, a pending invite (used up, with its role), or an email domain you let join. Signing in through a provider never makes an account for just anyone.
- **Join by email domain:** for example `acme.com` as Member. Public mail services can't be added.
- **Account → Sign-in with:**
  - Connect or disconnect providers.
  - An account made through a provider can set its first password.
  - The last way in can't be removed.
- **Settings → Team shows how each person signs in** ("Password · Google").
- **Security:**
  - The code flow with PKCE (S256), a one-time state (10 minutes) and a nonce.
  - The ID token's issuer, audience, expiry and nonce are checked.
  - Microsoft work emails count only with the `xms_edov` claim.
  - GitHub counts only a verified primary email.
  - Failed sign-ins count toward the login limit.
- `docs/sign-in.md`: setup per provider, who gets in, the endpoints.

## v0.27.2

Fix: the live demo didn't start since 0.27.0, and Ask Obzeri in it couldn't answer since 0.26.2.

### Fixed
- **The browser demo stopped on load** with `scryptSync is not a function`. Accounts (0.27.0) hash passwords with scrypt, and the demo runs the server in the browser on a stand-in for Node's crypto that had no scrypt. The stand-in now has it (@noble/hashes, same output as Node's). The dummy hash used to time unknown emails is now made on first sign-in, not when the server loads.

- **Ask Obzeri in the demo answered every question with "I couldn't put that together".** Since 0.26.2 the server wraps tool results in `<obzerver-data>` (prompt-injection protection), and the demo's scripted model couldn't read them. It reads them now.
- **The demo never dead-ends.** If an answer can't be written from what came back, it checks the app's health and answers from that. Questions are routed better too: "Are Redis timeouts related to checkout errors?" is about errors, "Which page is the slowest?" about speed, "What should I fix first?" about health.

### Added
- An end-to-end test: the real server on demo data, with the demo's model behind it, answers every suggested question (and a few typed ones, Hebrew included) with real numbers, never low confidence.
- A test that the demo's crypto stand-in has every `crypto.*` function the server calls, and that its scrypt matches Node's, so a new one can't break the demo unnoticed again.

## v0.27.1

Roles: owner, admin, member and viewer, per project.

### Added
- **Four roles:**
  - **Owner:** everything, in every project, including projects and other owners.
  - **Admin:** everything in the project, plus API keys and the MCP token, settings, status pages and the team. Admins can't change owners or make one.
  - **Member:** triage (errors, leaks, issues, tickets, incident updates), alert rules and SLOs, Ask Obzeri.
  - **Viewer:** sees everything, changes nothing, and can't ask Obzeri.
- **A different role in one project**, including **no access** (the project is hidden and refused). Settings → Team → the Projects column.
- **Invite with a role.**
- **Permissions under the roles:** every API route that changes something names the permission it needs (`permissions.ts`), and the server won't start with one that doesn't. Plus can later offer custom roles on the same checks.
- **The dashboard follows the role:**
  - What a role can't do is hidden or locked, with what it would take.
  - Viewers get a banner saying so.
  - A refused request says the role and what it takes: `Your role (viewer) can't do this: it takes a member or above.`
- **Email presets:** Integrations → Email fills in the SMTP settings for Resend, Postmark, Amazon SES or Gmail. The test email goes to you by default. The card now says it is also used for invites and reset links.
- `GET /api/auth` returns your per-project roles and what each role may do. New endpoint: `PUT /api/team/:id/projects`.

### Changed
- **Members can no longer do everything.** Existing members keep the member role: they can't manage keys or settings any more. Make them admins where they should.
- **Settings is split into tabs** (Team, API keys, Data and privacy, Integrations, and LLM calls once a project makes them) instead of one long page. Each tab has its own address (`/settings?tab=keys`), and old links to a card still open the right tab.
- **Settings → Team:** a role picker replaces *Make owner / member*; a legend of what each role does is under the list.
- **Projects:** only owners create, rename and delete them.

## v0.27.0

Accounts: everyone signs in with their own.

### Added
- **Accounts** instead of one shared dashboard password: email and password, hashed with scrypt.
- **The first account is the owner.**
  - On a server with a dashboard password: created by someone who knows it (a session already signed in with it counts).
  - On an open one: from Settings → Team.
  - Once it exists, the dashboard password signs nobody in.
- **Settings → Team** (owners):
  - **Invite** by email: a single-use link for 7 days, emailed when SMTP is set up and always shown to copy.
  - **Reset link** for someone locked out: single use, 24 hours, and it signs all their devices out.
  - **Make owner or member.**
  - **Disable or remove** an account (signed out at once). The only owner can't be demoted, disabled or removed.
- **Your account** (from the name at the bottom of the sidebar):
  - Change your password; it signs out your other devices.
  - Every device signed in (browser, address, last used), with **Sign out everywhere else**.
- **Sessions:** random tokens in an HttpOnly cookie (`Secure` behind https), stored only as a hash. They last 30 days from last use and end on the server when you sign out.
- **Rate limits** on wrong passwords, per address and per account. An unknown email and a wrong password get the same answer.
- **CLI:** `obzerver users`, and `obzerver users reset <email>` for a link when nobody can sign in.
- **API:** `/api/auth/*`, `/api/account/*`, `/api/team/*`. Read keys can't reach your account or the team.
- `docs/accounts.md`.

### Changed
- **Ask Obzeri's hourly limit** is per account.
- **`obzerver password`** only works before the first account exists.
- **Startup message:** the server says when `OBZERVER_PASSWORD` is no longer used.

## v0.26.4

Secret leaks point at the line that writes them.

### Added
- **The line that wrote a leak**: the file, line and function in the app's own code, with its source lines (redacted), on the leak's page and in `GET /api/secrets` and `list_secret_leaks`.
  - **The SDK** reads the stack at the moment it finds a secret, past Obzerver, the logger library and `node_modules`: the log call, or the LLM call for a prompt. Only when a secret is found, so it costs nothing otherwise.
  - **Errors** use their own stack: the first frame of the app's code.
  - **OpenTelemetry apps**: the log's `code.file.path` and `code.line.number` (or the older `code.filepath`/`code.lineno`) when they're sent.
- **Fix with AI on a leak**: a prompt that says what leaks, the line and its source, and how to fix it without losing what the log is for (only the needed fields, or the last 4 characters; lowering the log level is not a fix). It ends by reminding you to rotate the secret. With the protections of 0.26.2: no prompt when the text carries instructions addressed to an AI. Not offered without a line.
- The demo's failed-login leak points at `src/auth/auth.service.ts:47`.

### Changed
- A leak's place now includes the file and function (not the line, which moves with every edit) when they are known, so two functions leaking through the same logger and route are two places to fix. Leaks reported by an older SDK keep their place.
- The HTTP method label is wider, so `DELETE` no longer touches the path next to it (routes lists, Slowest routes).
- Routes reported without a leading slash (ASP.NET's `api/reports/{id}`) are shown with one, so all paths start in the same column. Only the display changes; search and links use the route as reported.
- In Slowest routes, the service and calls line starts under the path again.

## v0.26.3

The runtime in the investigation, and .NET Framework apps on IIS.

### Added
- **Check 7, the runtime**, in every investigation, per service, before vs during:
  - **Thread pool starvation** (.NET): work items waiting for a thread while the pool adds threads slowly, with the usual cause (`.Result`/`.Wait()` on async code).
  - **A blocked event loop** (Node).
  - **Garbage collection** time per minute.
  - **CPU** saturation.
  - **Restarts**: a process that started on the same version around the start (a crash, an IIS application pool recycle). A process on a new version is a deploy, and check 2 already covers it. Restarts long after the start count as consequences, not causes.
- **A runtime hypothesis**, validated, ruled out or inconclusive like the others. It rules out only what was measured ("No thread pool data" when there is none).
- **.NET Framework guide** (`docs/dotnet.md`): ASP.NET, MVC, Web API and WCF on IIS through the OpenTelemetry automatic instrumentation (.NET Framework 4.6.2+), with `Web.config` settings and a warning that registering it restarts IIS. Worker processes show as instances, so check 7 sees recycles; the recycle reason comes later with Windows/IIS support in Plus.

### Changed
- The investigation has seven checks.

## v0.26.2

Telemetry is untrusted: protection against prompt injection through logs, errors and traces.

### Added
- **Telemetry is handed to AI as data**, in Ask Obzeri, the MCP server, Copy investigation and Fix with AI:
  - The AI is told text from the app may contain instructions aimed at it and must never follow them.
  - Ask Obzeri's tool results are wrapped in `<obzerver-data>` (the content can't close it).
  - Code and error messages are fenced so they can't close their block and continue as instructions.
- **Hidden text removed**: Unicode tag characters (decoded first, then checked), bidi overrides and zero-width characters, everywhere an AI reads.
- **Detection** of text addressed to an AI:
  - What it catches: overrides, new instructions, personas, role tags and chat templates, fake tool calls, "tell the agent to", secrecy, exfiltration, destructive commands, Hebrew.
  - Narrow enough that ordinary log lines don't match.
- **Where you see it**:
  - Ask Obzeri steps and answer checks say what was found and where.
  - Investigations show a warning with the excerpt.
  - MCP results get a warning item after the unchanged JSON.
- **No Fix with AI** when the suspect's own error message or source lines contain text addressed to an AI.
- **No links to other sites in AI answers**: removed on the server (the checks say so); the dashboard renders any that remain as text with their host.
- `test/injection.test.ts`:
  - The attack corpus through the real ingest path.
  - Ordinary log lines that must not raise alarms.
  - Ask Obzeri against a fake model that repeats a phishing link.
  - MCP.
  - Investigation and Fix with AI in `investigation.test.ts`.
- The demo has a gift-card error with planted instructions during the 1.5.0 incident; its investigation flags it.
- `docs/ai-safety.md`.

### Fixed
- The investigation Markdown pointed agents to MCP tools that don't exist (`get_trace`, `get_error`); now `get_execution` and `get_error_details`.

## v0.26.1

Fix with AI: from the investigation's suspect to a coding agent with a precise prompt.

### Added
- **Fix with AI** on a high-confidence suspect (the investigation page).
  - One button with a menu, and a shimmer (still for reduced motion).
  - **Copy prompt**: a fix prompt for any coding agent.
  - **Open in Cursor**: a prompt link. Cursor fills it in; you review and send it.
  - **Copy Claude Code command**: `claude '…'`, quoted for bash and zsh.
- **The fix prompt** contains:
  - What Obzerver concluded.
  - The file, line and function, with the share of failing calls and the release.
  - The error and its source lines, with the failing line marked.
  - The evidence for the named cause.
  - What was ruled out, and what else was unusual but is not part of this fix.
  - How to work: confirm in the code first (and stop if it doesn't explain the error), smallest change, a test that fails before the change, run the tests, summarize.
  - Links back to the investigation and the error group.
- **Size limit**: the prompt stays under 3,600 characters so the Cursor link always works. Extra facts, then source lines, go first when it's longer.
- `get_investigation` (MCP) and `GET /api/anomalies/groups/:id/investigation` return the prompt as `fixPrompt` (null when the suspect isn't specific enough).
- With a medium- or low-confidence suspect, the card says so and points to *Copy investigation for AI*.

## v0.26.0

Incident investigation: from "checkout errors are up" to the release, the line and what was ruled out.

### Added
- **Investigate** on an anomaly opens its **incident investigation** (`/investigations/:id`). Six checks, computed from the data with no AI and in well under a second:
  1. What is unusual.
  2. The last release.
  3. Failing vs OK calls.
  4. The database.
  5. Outbound services.
  6. The suspect.
- **Hypotheses**: a release, more traffic, an outbound service, the database, one tenant/user/instance, the code. Each is validated, ruled out or inconclusive, and cites numbered facts. Ruled-out ones are shown. On top, one sentence with the most likely cause.
- **The suspect**: the line of the app's own code the failing calls throw from, with its source (the line highlighted), the error, the share of failing calls and the release it first failed on. For a slowdown, the step that added the most time per request.
- **The database check** covers queries and pool waits per request, plus SQL Server waits, blocking and deadlocks. SQL Server only counts for apps that call it in these routes.
- **The outbound services check** gives failures and time per call per host, before vs during.
- **Release check rule**: a release that served the same calls fine before the trouble began is only inconclusive.
- **Copy investigation for AI**: the investigation as Markdown for a coding agent. The `get_investigation` MCP tool returns the same.
- **Investigate** on an error group, when an anomaly on its route opened in the last 24 hours.
- Anomaly alerts link to the investigation and end with its verdict.
- The demo has the 1.5.0 coupon bug as an anomaly; its investigation finds the release and `CheckoutService.applyCoupon`.
- `docs/investigation.md`.

### Changed
- *Investigate* on an anomaly opens the investigation page instead of the evidence inline; the evidence is at its bottom.

### Fixed
- Opening a database another connection briefly held (a restarted server's checkpoint still finishing) could fail at once with "database is locked": the busy timeout is now set before switching to WAL.

## v0.25.4

Redaction before storage: on by default, per signal, and with no debugging cost.

### Added
- **Personal data is taken out before storage**, in the app and at the collector, never just hidden in the dashboard: what isn't stored can't come back out through the API, MCP or an export. Logs, traces, database statements and LLM conversations each have their own rules (`redaction.logs`, `.traces`, `.sql`, `.llm`).
- **Pseudonyms instead of blanks**: emails, phone numbers and IPs become a stable token (`[EMAIL:7f3a9c21]`, an HMAC keyed by a secret derived from the ingest key). The same customer has the same token in every log, request and error, and **searching Requests or Logs by the real value finds them** (letter case, and spaces or dashes in phone numbers, don't matter). Cards, IBANs and SSNs become `[CARD]`, `[IBAN]`, `[SSN]`; secrets stay `[REDACTED]`. `redaction.pseudonymize: false` gives plain markers.
- **Settings → Redaction**, one tab per area (logs, traces, database, LLM): the project's rules, applied by the collector to every app (OpenTelemetry ones included) from the moment they're saved: personal data on or off per signal, more field names, named patterns (`[ORDER]`). Invalid patterns are refused. Also `GET`/`PUT /api/redaction`.
- **What was taken out**, last 30 days, per kind and signal, in the apps and at the collector (counts only).
- Error source-context lines and error operations are redacted too.
- `docs/redaction.md`.

### Changed
- **Personal data is now redacted by default in logs and traces**, not only in LLM content. Apps on `^0.25` get it with the next install; `OBZERVER_REDACT_PII=off` (or `redaction.pii: false`) keeps 0.25.3's behaviour.
- The collector redacts personal data in data from OpenTelemetry apps before storing it.
- LLM content uses pseudonyms too (`[EMAIL:…]` instead of `[EMAIL]`).
- The demo's apps log pseudonyms, and searching the demo by a customer's email finds them.

## v0.25.3

Caches on the Queries page.

### Added
- **Cache hit ratio** on Queries: the share of reads that found their key, per statement, coloured (green from 80%, amber from 50%). The column shows once any query reports it.
- **Redis reads say hit or miss**, with no setup: ioredis `GET`, `GETEX`, `GETDEL`, `HGET` and `JSON.GET` mark a nil reply as a miss. Keys and values are still never recorded.
- **Hazelcast over OpenTelemetry**: spans with `db.system.name` `hazelcast` (and other key-value caches: Memcached, Aerospike, Couchbase, Ignite, Valkey…) are database spans named by operation and map (`hazelcast GET products`), never by key, with `cache.hit` (or `db.response.hit`) as hit or miss. The same tag works on Redis spans from other languages.
- `docs/dotnet.md`: a Hazelcast section, with the wrapper that makes the client's calls spans (the Hazelcast .NET client emits none of its own).
- The demo's .NET reports API caches report metadata in Hazelcast, and its shop's Redis reads have hits and misses.

### Changed
- Queries' empty state mentions queries and caches that arrive over OpenTelemetry.

## v0.25.2

### Added
- **Copy prompt for AI** on Connect an app (and the empty Overview): the steps for the language and framework you picked, as a prompt for a coding agent (Claude Code, Cursor, Copilot…). It carries your server's address, a key created on that page (an existing one can't be shown, so the agent is told to ask for it and never invent one), and the rules: configuration where the project already keeps it, the key never committed, the instrumentation loaded first, the example code applied to the app's real entry file rather than copied in.

## v0.25.1

Scrubbing in the SDK, tail sampling, and more AI integrations in `@obzerver/plugin-llm`.

### Added
- **Scrubbing in the SDK, on by default.** Personal data is taken out of prompts, responses, tool arguments and tool results before they leave the app: email addresses, phone numbers, card numbers (Luhn-checked), IBANs (check digits verified), US SSNs and IP addresses, each replaced by its kind (`[EMAIL]`, `[PHONE]`, `[CARD]`…), on top of the secret masking. The patterns are narrow on purpose: dates, prices, token counts, versions, order numbers and timestamps stay. Only counts are sent; the call's page shows *Scrubbed in the app before sending: 2 emails, 1 phone number*. Options: `llm.scrub: { pii: [...], patterns: [...] }` or `false` (`OBZERVER_LLM_SCRUB=off`).
- **Tail sampling, on by default.** Whether a run keeps its spans is decided when it ends: every failed run and every run that recorded an error (handled errors too), requests slower than `slowMs` (default `http.capture.slowerThanMs`, 2000), jobs slower than `slowJobMs` (30000), runs whose LLM calls used `expensiveTokens` tokens or more (50000), and runs your `keep(run)` keeps. The rest are kept at `tracesSampleRate`. The request's page says why one was kept (*Spans: 12 · kept: slow*). `tailSampling: false` (`OBZERVER_TAIL_SAMPLING=off`) goes back to sampling up front, keeping failures.
- **AWS Bedrock** in `@obzerver/plugin-llm`: `Converse`, `ConverseStream`, `InvokeModel` and `InvokeModelWithResponseStream` through `@aws-sdk/client-bedrock-runtime`, with the conversation, tokens (cache reads included), time to first token and the reply; Claude bodies read in full, every model's tokens from Bedrock's own counts. Bedrock's Claude models (including `us.`, `eu.`, `global.` inference profiles) are priced as Anthropic's.
- **Agent frameworks:** their steps as spans, with each model call under the step that made it.
  - **OpenAI Agents SDK:** agents, tools, handoffs, guardrails. No set-up.
  - **LangChain.js** (and LangGraph): chains, graphs, tools, retrievers. No set-up, for `require` and `import` alike.
  - **Mastra:** agent runs, workflows and their steps, tool calls, with `obzerverExporter()` in Mastra's observability config.
- New span kinds in the waterfall: **Agent step** and **Tool call**, with the tool's input and output (scrubbed).
- The demo's assistant answers order questions with an agent, and its customers' details are scrubbed.

### Changed
- Plugin API: `startSpan(…, parent)`, `currentSpan()`, `onModule(name, patch, { esm })`, `cwd` and `scrubber`.
- `llm({ integrations: false })` turns the framework and Bedrock integrations off.

## v0.25.0

LLM capture now lives only in `@obzerver/plugin-llm`.

### Breaking
- **`@obzerver/node` no longer records LLM calls by itself.** The copy built in since 0.23 (and kept in 0.24 as a fallback) is gone. Install the plugin next to the SDK: `npm i @obzerver/plugin-llm`. It loads on its own, and the `llm` and `instrument.llm` options work unchanged. Without it, no LLM calls are recorded.

### Added
- **Install hint:** if the app has `openai`, `@anthropic-ai/sdk`, `@google/genai` or `ai` installed but not the plugin, the SDK says once at start which it found and the command to run. With `plugins: false` it stays quiet.

### Changed
- `@obzerver/node` is smaller: no LLM code. The LLM test suite (real openai, @anthropic-ai/sdk, @google/genai and Vercel AI SDK calls against a stand-in provider) moved to the plugin, with those libraries as the plugin's dev dependencies only.
- The 0.24 notice ("recorded by the copy built into @obzerver/node…") is gone.
- `@obzerver/node` goes from 114 files (144 KB) to 105 (130 KB).

### Fixed
- The `@obzerver/node`, `@obzerver/plugin-llm` and `@obzerver/server` builds clear `dist` first. Before, files from an earlier build stayed and were published with the package.

### Upgrading
- `npm i @obzerver/node@0.25 @obzerver/plugin-llm@0.25`, same version for both. Nothing changes on the server, and calls already recorded stay.

## v0.24.1

Real LLM costs: what the providers billed, not only what tokens times list price comes to.

### Added
- **LLM billing** (Settings): connect an Anthropic admin key (Usage and Cost API) or an OpenAI admin key (organization costs API), optionally limited to some workspaces or projects. Or set `OBZERVER_ANTHROPIC_ADMIN_KEY` / `OBZERVER_OPENAI_ADMIN_KEY` (and `…_SCOPE`). Obzerver fetches the last 35 days on connect, then every 6 hours, a day at a time.
- **Billed vs estimated** on the Spend tab: both totals, per model, with the difference explained: models billed that no app here reported (another app on the same key), charges that aren't tokens (web search), and calls on another tier (flex, priority).
- **Costs follow the bill.** For each day a provider has reported, the LLM calls page's cost card and chart ("Cost (as billed)"), budgets, budget emails and who spends use what was billed: each call's cost is scaled by its day's and model's billed-to-estimated ratio, so tenants, users, routes and jobs add up to the bill. Later days stay estimated, and the cards say so. The Models tab stays estimated per model; Billed vs estimated has the billed side.
- **API and MCP:** `GET /api/llm/billing`, `PUT`/`DELETE /api/llm/billing/:provider`, `POST /api/llm/billing/sync`, `GET /api/llm/reconcile`; `llm_usage` takes `billing: true`.
- **Closer estimates:** the SDK (and `@obzerver/plugin-llm`) records each call's **service tier** (Anthropic `priority`, OpenAI `flex`/`priority`) and Anthropic's **1-hour cache writes**, priced at their own rate (2× input) rather than the 5-minute rate.
- The demo has a made-up bill, so the card can be tried without a key.

### Changed
- **Connect an app** in the header turns solid brand red while you're on its page. Keyboard focus on buttons is a brand-red ring instead of the browser's blue outline, and clicking with the mouse leaves no outline.

### Notes
- Google Gemini has no cost API; its costs stay estimates.
- Admin keys are stored on your server, shown masked, and used only to read costs.

## v0.24.0

Plugins. What only some apps need now ships as its own package, starting with LLM calls.

### Added
- **`@obzerver/plugin-llm`**, a new package. LLM capture (OpenAI, Anthropic, Google Gemini, the Vercel AI SDK and OpenAI-compatible APIs) moves out of `@obzerver/node` into it. `npm i @obzerver/plugin-llm` and nothing else: the SDK loads installed `@obzerver/plugin-*` packages on its own. Apps that don't call LLMs no longer carry that code.
- **The plugin model** in `@obzerver/node`:
  - **Loading:** a plugin is `{ name, version, setup(api) }`. The new `plugins` option lists plugins to pass them options (`plugins: [llm({ captureContent: false })]`); `false` loads no installed plugin. One plugin per name; a listed one wins over a found one.
  - **API:** plugins see the SDK only through a small API: the current request (trace, user, tenant), spans, the queue to the server, the secret masker and leak reports, and a hook that sees every `fetch` first.
  - **Versions:** plugins are released with the SDK. A plugin from another minor line is named at start, and one that fails to start is skipped and named.
  - **Types:** `ObzerverPlugin`, `PluginApi` and the rest are exported.

  See [docs/plugins.md](docs/plugins.md).
- **Server feature modules:** SQL Server and LLM calls each register their routes, MCP tools, retention tables and after-ingest work (LLM budgets) from one place, `packages/server/src/features/`. `/api/meta`'s `uses` comes from the same list.
- **Dashboard feature registry:** each feature declares its sidebar item, pages, Settings and Usage cards, and its card on Connect an app (`packages/dashboard/src/features`).

### Changed
- **LLM calls without the plugin still work in 0.24.** The copy built into `@obzerver/node` is used when `@obzerver/plugin-llm` isn't installed. It says once that it is moving, and it is removed in 0.25. The `llm` and `instrument.llm` options work unchanged with the plugin.
- **Connect an app:** the *LLM calls* card says to install `@obzerver/plugin-llm`.

### Fixed
- **The browser demo had no LLM calls.** It generates 8 requests a minute, and the assistant's 3% share rounded to none. Occasional demo services now carry fractions over from minute to minute, so light traffic still has them. The blog service was hit the same way.
- **The demo's 30 days of LLM history were added twice:** by `obzerver seed`'s second pass, and by the browser demo's second pass and each live top-up. They are now added once.
- The LLM calls page's empty state says to install `@obzerver/plugin-llm`.
- Dollar amounts show cents from $1 up ("On pace for $57.65", not "$57.651").

### Publishing
- Order: `@obzerver/node`, then `@obzerver/plugin-llm` (its first publish needs `--access public`), then `@obzerver/server`.

## v0.23.3

LLM calls, part 4: alerts and SLOs. Also, optional features stay out of the way until a project uses them.

### Added
- **LLM alert rules,** each narrowed to an application, a route or job, and a model:
  - **LLM cost:** dollars per window. Anomaly mode (an hour far above the twelve before it) or a fixed amount. The message names the window: "LLM cost is $16 in the last 60 minutes".
  - **LLM call failure rate.**
  - **LLM calls rate-limited by the provider (429 %).**
  - **LLM time to first token, p95.**

  They are checked every 30 seconds against every call, sampled or not, and notify like any rule.
- **LLM SLOs.** An SLO can measure LLM calls, optionally for one model: calls that succeed (429s count as bad) and, if you set a wait threshold, start answering within it (the first token when streamed, the whole answer otherwise). You get the error budget, burn-down and burn-rate alerts as for requests.
- **Simple mode:** a *LLM costs spike* switch, offered once the project makes LLM calls. The secret-leak switch now mentions LLM prompts.
- **Connect an app** has an *LLM calls* card that says what is tracked and how (Node.js automatically, other languages through `gen_ai` spans).
- The demo has an *Assistant answers* SLO and three LLM rules.

### Changed
- **Shown once used:** **LLM calls** and **SQL Server** join the sidebar once the project uses them (its first LLM call, or a SQL Server added, or an LLM rule or SLO). Until then the LLM cards on Usage and in Settings, the LLM rule types and the LLM SLO kind stay hidden too. `/api/meta` reports this as `uses`.

## v0.23.2

LLM calls, part 3: who spends, and what leaks.

### Added
- **Spend tab** on the LLM calls page. It shows cost per **tenant**, **user** or **route and job** in the window, with:
  - each one's share
  - the change from the window before
  - the model each one mostly uses
  - its calls, one click away

  This month against the budgets sits on top. When most of the cost has no tenant or user, the tab says how to set them.
- **Every LLM call carries its user and tenant**, from the request it ran in (`setUser` / `setTenant`, even when set after the call). The tenant and user pickers now narrow every LLM view.
- **LLM budgets** on **Usage → LLM spend**, per project:
  - **Budgets:** a monthly budget emailed at thresholds (default 80% and 100%), and monthly budgets **per tenant** and **per user**, emailed once a month for each one that goes over.
  - **On the card:** this month, last month, the pace to the end of the month, cost per day, and the tenants and users spending most against their budgets.
  - Budgets warn and never block.
- **Secrets sent to an LLM are leaks.** A password, key, token or card number in a prompt or tool arguments (or in a response) is masked in Obzerver's copy and reported in **Secret leaks**, naming the model and the route or job. The alert and issue say it reached the provider, so rotate it. This works whether or not conversations are captured, and the server also finds them in OpenTelemetry conversations. SDK option `llm.detectSecrets` (default on).
- **Settings → LLM conversations:** keep every conversation, only failed calls', or none, per project. Tokens, cost, timing and leak reports are kept either way. The waterfall says when a conversation wasn't kept.
- MCP `llm_usage`: `by: tenant | user`, and `budget: true` for this month against the budgets.
- API:
  - `GET /api/llm/spend`
  - `GET /api/llm/budget` and `PUT /api/llm/budget`
  - `GET /api/llm/content` and `PUT /api/llm/content`
  - `/api/llm/*` take `tenant` and `user`
- The demo's assistant has heavy users (one tenant above all), 30 days of LLM history, and a customer who pastes a password into the chat.

### Changed
- **Secrets in logs** is now **Secret leaks**, since it covers LLM prompts too. The built-in alert is now *Secret leaked (logs, errors, LLM prompts)*.

## v0.23.1

LLM calls, part 2: see it.

### Added
- **LLM calls page**, under Activity after Traces, with two tabs (styled like Requests and SQL Server):
  - **Calls:**
    - cost (with the change from the window before), calls, failures, provider 429s and the median time to first token
    - cost over time by model, and calls and failures over time
    - every call (newest, slowest, most expensive or failed), with its model, tool calls, the route or job that made it, tokens (cached), cost, first token and latency
    - opening a call goes to its request with that call open in the waterfall
  - **Models:** each model's calls, failures and 429s, tokens in (cache share) and out, cost per call, p50/p95, first token and cost. Opening one lists its calls.
- **Settings → LLM prices:**
  - the built-in prices, which you can search, each with an Override link
  - models called in the last 30 days with no price, one click from adding one
  - your own prices (input, output, cache read, cache write), saved for the project
- `?span=` opens a span in a request's waterfall and scrolls to it.
- API:
  - `GET /api/llm/overview`
  - `GET /api/llm/calls` with `model`, and the `service` and `env` filters
  - `GET /api/llm/prices` lists unpriced models
- The demo's assistant sorts each question with gpt-5.4-mini first, and sometimes sums the conversation up on Gemini 2.5 Flash.

### Fixed
- **A model was priced as another model whose name it starts with:** `gpt-5.5-mini` was charged as `gpt-5.5`. Only a date or version after the name (`-20261001`, `-2026-11-12`, `@20261001`, `-latest`, `-001`) now counts as the same model. Another word makes another model, which stays unpriced until you add it.

## v0.23.0

LLM calls, part 1: capture. Every call to a language model, with its conversation, tokens, cost and timing, in the
trace of the request that made it. See [docs/llm.md](docs/llm.md).

### Added
- **LLM calls caught with no setup** in Node.js: **OpenAI** (Chat Completions, Responses, Completions, Embeddings, and any OpenAI-compatible endpoint: Azure OpenAI, Groq, Mistral, OpenRouter, Ollama…), **Anthropic** (Messages), **Google Gemini** (`generateContent`, streaming, `embedContent`) and the **Vercel AI SDK** through those providers. Streamed or not: the stream reaches your code unchanged and Obzerver reads it as it passes.
- **An LLM span in the waterfall**, with its cost beside its name. Open it for:
  - the model asked for and the one that answered, the provider, and why it stopped
  - the **conversation** (system, user, assistant and tool messages) and the response, with the **tools it called and their arguments**
  - the settings and the tools offered
  - tokens in (cached), out (reasoning), **cost**, latency and **time to first token**
- **What a request spent on LLM calls**, at the top of its page: cost, calls, failures, tokens in and out, time, by model.
- **A usage record for every call**, sampled or not, priced by the server when it arrives. Calls with no known price keep their tokens and show no cost (never $0).
- **Prices built in** for Anthropic, OpenAI and Google models (USD per million tokens, as of 2026-12-06), with cache reads, cache writes and long-context rates. Dated and provider-prefixed model names are priced as their model. Override or add prices with `PUT /api/llm/prices`; a page in Settings comes in 0.23.1.
- **Secrets masked** in prompts and responses before they leave your process, and again on the server. New secret rules for **OpenAI** (`sk-proj-…`) and **Anthropic** (`sk-ant-api03-…`) keys, which also apply to logs and errors.
- **Content controls:** `llm: { captureContent: false }` (or `OBZERVER_LLM_CONTENT=false`) records models, tokens, cost and timing without the conversation. `llm.maxContentChars` (default 32000) caps what is kept per call: long messages are clipped, and long conversations keep their start and end with a note. `instrument.llm: false` turns it off.
- **Other languages:** OpenTelemetry spans with `gen_ai.*` attributes (Python, .NET, Java instrumentations) become LLM spans, with messages when the instrumentation records them, and their usage is kept and priced.
- **MCP:** `llm_usage`: calls, failures, 429s, tokens and cost by model or by operation, and single calls (slowest, most expensive, failed) with their request. Ask Obzeri can use it.
- **API:**
  - `GET /api/executions/:id/llm`
  - `GET /api/llm/usage`
  - `GET /api/llm/calls`
  - `GET /api/llm/prices` and `PUT /api/llm/prices`
- **The demo** has a support assistant (`assistant-api`): an embedding search, then Claude answering. It sometimes calls a `lookupOrder` tool before it answers, and now and then it hits a rate limit.

### Changed
- The Deadlocks list on the SQL Server page shows its paging bar only past 20 groups, so it no longer leaves a gap under a short list.
- The README's SQL Server screenshots open on the Blocking / Deadlocks / Waits tabs.

## v0.22.2

The SQL Server collector, part 2: deadlocks.

### Added
- **Deadlocks**, read from SQL Server's own records: the built-in `system_health` session keeps a report of every deadlock. The collector reads new ones every 30–60 s on the same read-only login, from its event files (after the file and offset it read last; from the start again if that file has rolled away) or, where those aren't readable (Azure SQL Managed Instance), its ring buffer. Nothing to set up on the server, and deadlocks from before Obzerver was connected come in too.
- **On the SQL Server page:** a Deadlocks count among the numbers at the top, and a **Deadlocks** list grouped by the statements involved (the same deadlock again is one row), with the pattern, how often and when last. Open one for:
  - **the pattern and its fix:** two transactions taking the same locks in **opposite order**; **read then update** in one transaction (shared locks converted); **a scan** locking more than it needs (usually a missing index); **serializable range locks**; a **parallel query** deadlocking with itself. Where it can, in this deadlock's own terms ("session 92 locked Reports, then wanted Exports; session 95 locked Exports, then wanted Reports").
  - **a lock graph:** sessions and the locks each held and wanted.
  - **each session:** the victim (rolled back) or the one that went on, its statement (values taken out), the locks it held and wanted on which table and index, its isolation level, how long it waited, and **the request that ran it** (by session ID and when its batch started; the report's local times are turned into UTC).
  - **the other times it happened**, and the report as SQL Server wrote it, as an **.xdl** file that SSMS opens as its graph.
- **The SQL Server page has tabs:** **Blocking**, **Deadlocks** and **Waits** (the tab is in the address: `/sqlserver/deadlocks`). The status and the numbers at the top stay above them, and each number opens its tab. Red counts show while something is blocked and when there were deadlocks in the window. Older `?episode=` and `?deadlock=` links open the right tab.
- **A request's page** says when its query was the **victim of a deadlock** (error 1205), or was in one and went on, with a link to it.
- **MCP:** `sqlserver_deadlocks` (the groups, or one deadlock with each side and its request); Ask Obzeri can use it.
- **API:** `GET /api/sqlserver/deadlocks`, `/deadlocks/:id`, `/deadlocks/:id/xdl`, and `GET /api/executions/:id/deadlocks`.
- **The demo** has deadlocks every few hours: an export (UPDATE Reports, then INSERT Exports) against a report deletion (DELETE Exports, then DELETE Reports).
- `scripts/mssql-check.ts` makes a real deadlock between two jobs and checks the collector reads it, with both sessions, the victim tied to the job that got error 1205, the pattern, and the .xdl.

## v0.22.1

Small changes to how you find your way around: connecting an app gets its own place, for every language Obzerver
takes data from.

### Added
- **Connect an app** button at the top, beside Ask Obzeri (both modes). It's filled while no app has reported yet, and a quiet outline once apps are reporting.
- **A Connect an app page** (`/setup`), split out of Settings. Pick a language (**Node.js, Python, .NET, Java, Go, Next.js**, or any other OpenTelemetry SDK) and a framework (Express, Fastify or zero-code; FastAPI, Flask or Django; ASP.NET Core; the Java agent; `net/http`; `@vercel/otel`). Each gives the install command, the environment filled in with this server's address and your key, the code (none for zero-code), what is traced automatically, and the full guide. Combinations not yet tried with Obzerver say so.
  - **Waiting for the first data:** the page shows each app as it starts reporting, so you know the setup worked.
  - **Databases:** a section leading to the SQL Server collector.

### Changed
- **Settings** is just settings now: keys, retention, history, integrations, with a link to Connect an app. The sidebar entry is "Settings" (it was "Setup & settings").
- **Sidebar:** Issues comes right after Alerts (alerts open issues), before SLOs and Status pages.
- **Simple mode:** the sidebar's "Settings" became **Connect your app**; Settings opens from the gear at the top.
- A new project, and the "Tag your deploys" to-do, now lead to Connect an app.

### Fixed
- **`https://undefined` as the server address** in setup and the MCP settings, behind proxies that don't pass the `Host` header and over HTTP/2. The server now reads HTTP/2's `:authority` and, behind a trusted proxy, `X-Forwarded-Host`. When none of them says, the dashboard uses the address it was opened at. `OBZERVER_PUBLIC_URL` still comes first.

## v0.22.0

The SQL Server collector, part 1: blocking and wait stats, read from SQL Server itself and tied to the requests that
caused them. (Deadlocks, plans and plan regressions, and anomalies on blocking and waits come in 0.22.1 to 0.22.3.)

### Added
- **SQL Server collector:** Obzerver connects to SQL Server with a **read-only login** (`VIEW SERVER STATE`, or `VIEW SERVER PERFORMANCE STATE` on 2022+; no database access) through `tedious`, and reads its DMVs: blocking every 15 s, wait stats every minute. Its session never waits long for a lock (`LOCK_TIMEOUT 2000`), gives way in a deadlock and reads without shared locks. SQL Server 2016 and later, and Azure SQL Managed Instance.
  - Set up from the new **SQL Server** page (paste a connection string or fill in the fields, **Test connection**, save) or with `OBZERVER_MSSQL` (an `mssql://` URL or an ADO.NET string; several, one per line). Per project, like everything else. The password is never sent back to the browser.
  - **Test connection** says what is wrong in words: unreachable host, an untrusted certificate (turn on *Trust server certificate*), a failed login, a login without `VIEW SERVER STATE` (and what to grant). A login that can change data (sysadmin, `db_owner`, `db_datawriter`) works, with a warning.
  - Kept in SQLite with the raw retention (`OBZERVER_RETENTION_DAYS`); removing a server deletes what was collected from it.
- **Blocking now:** every head blocker and the sessions waiting on it, as a tree, with the wait type (explained on hover), how long, the statement (values taken out, EF Core's `SET NOCOUNT ON;` and parameter list too), database, client host, process ID and program. A head blocker that is **idle with a transaction open** is called out, with how long it has held its locks with nothing running. Sessions blocking each other in a circle are shown as such.
- **Blocking history:** each episode (one head blocker holding others up once a session has waited 1 s): when it began, how long, how many sessions it held up and how many at once, the longest wait, the total time held up and the wait types. Open one for the chain at its worst and every session it held up.
- **Wait stats:** what SQL Server waited on, as deltas between samples, idle and background waits left out: by kind (locks, disk I/O, CPU, memory, latches, network, parallelism) over time, in *tasks waiting on average*, with signal waits counted as CPU; and each wait type with what it means, its share, average wait, share spent waiting for a CPU, and the change from the same length of time before. A restart or `DBCC SQLPERF(…, CLEAR)` starts the measuring again.
- **Sessions lead to requests (SPID):** the Node SDK puts the SQL Server **session ID** on every `tedious` query span (`mssql`, TypeORM, Sequelize, Knex, MikroORM), read off the TDS packet headers (nothing is queried). The collector finds the span with that session ID that started when SQL Server says the request did: a blocked query leads to its request, and an idle head blocker to the request that left its transaction open. Without a span (an older SDK, not sampled, still running) a session still leads to its app instance, by the host and process ID SQL Server keeps. .NET apps add the session ID as `obzerver.mssql.session_id` in one `EnrichWithSqlCommand` line ([docs/dotnet.md](docs/dotnet.md#sql-server-session-ids)).
- **A request's page** says when its query was caught in blocking (it waited, or it held others up), with a link to the episode.
- **MCP:** `sqlserver_blocking` (the chains now and the episodes, or one episode with every session it held up, each with its request) and `sqlserver_waits`; Ask Obzeri can use both.
- **API:** `GET/POST /api/sqlserver/servers`, `PUT/DELETE /api/sqlserver/servers/:id`, `POST /api/sqlserver/test`, `GET /api/sqlserver/summary`, `/live`, `/blocking`, `/blocking/:id`, `/waits`, and `GET /api/executions/:id/sqlserver`.
- **The demo** has a SQL Server (reports-api's database): exports that keep their transaction open while they render hold up the sales reports, one of them right now, and a day of wait stats with a nightly job's disk reads.
- `docs/sqlserver.md`, and `scripts/mssql-check.ts`: checks the collector against a real SQL Server in Docker on your machine (a read-only login that really can't read or change data, a live blocking chain from an app with the SDK, the episode with each session tied to its job, lock waits in the wait stats, and the connection test's answers).

## v0.21.4

### Added
- **Database versions:** the SDK reports each database server the app talks to and its version, learned for free while connecting (nothing is queried): PostgreSQL through `pg` (and Drizzle, Kysely, TypeORM, Prisma's pg adapter), MySQL and MariaDB through `mysql2`, SQL Server through `tedious`.
  - A **Databases** card on the Queries page lists each server with its version, host, database and the apps using it. It also says when the server was upgraded or downgraded ("upgraded from 15.8, 3d ago"), and flags a window with more than one version in use (a rolling upgrade, or replicas on different versions).
  - The Connection pools card shows the version next to the database ("PostgreSQL 16.4").
  - An upgrade around an anomaly is part of its evidence ("PostgreSQL on db-primary (shop) went from 15.8 to 16.4 (upgrade) 12 min before this began").
  - New: `GET /api/databases` and the MCP tool `list_databases`.
  - postgres.js and MongoDB don't report a version, and apps over OpenTelemetry don't send one.
- **Connection-pool waits from .NET (and any app over OpenTelemetry):**
  - **Pool timeouts:** a pool that ran out is a failed connection wait in the Connection pools card, with nothing to add to the app. That covers SqlClient's `Timeout expired… obtaining a connection from the pool` and Npgsql's `connection pool has been exhausted`.
  - **Every wait:** a span named `connection wait` (or with `obzerver.span.kind` = `pool`) is a wait for a pooled connection, like the Node SDK's. `docs/dotnet.md` has a 30-line EF Core `DbConnectionInterceptor` that times `Open()`, and a 4-line version for Dapper and plain `SqlConnection`. Opens under 1 ms (a free connection) are left out.
  - The demo's ASP.NET Core app reports its waits.

### Changed
- **Requests, Jobs and Operations tables:** the name column has room on a laptop for the path next to a 429 tag (290px), and the number columns are tighter. "Last" no longer wraps.
- **Custom metrics:** the metrics list is wider (300px), so names like `cache.hit_ratio` show in full.

### Fixed
- **Pointer cursor:** buttons and other clickable items across the dashboard showed the arrow cursor (the metrics list, the "Waited most" links, and more); they now show a pointer. Table headers you can't sort by keep the arrow.

## v0.21.3

SQL Server from Node.

### Added
- **SQL Server, instrumented automatically:** every statement sent through `tedious`, the driver under `mssql` (its default), TypeORM, Sequelize, Knex and MikroORM, is a query span, with nothing to configure:
  - queries with parameters and without, stored procedures (`EXEC GetOrdersForCustomer`), prepared statements (each run, as its SQL, not `sp_execute`) and transactions (`BEGIN`, `COMMIT`, `ROLLBACK`);
  - T-SQL values are taken out before anything leaves the process: `N'…'` strings, `0x…` binary values and `@parameters` become `?` (`@@ROWCOUNT` stays), the same shape the server gives SQL Server statements arriving over OpenTelemetry, so a Node app's and a .NET app's statements group alike;
  - names like `SELECT Orders`, `MERGE Stock`, `EXEC usp_GetOrders` (schema and brackets left out), the database, host, row count and the ORM that sent it;
  - `mssql`'s own check of a pooled connection (`SELECT 1`) isn't recorded.
- **Connection-pool waits for `mssql`:** a call that waits for a free connection in `mssql`'s `ConnectionPool` gets a `connection wait (mssql)` span, with why (all connections busy, or one being opened), how many calls were ahead and the pool's size. They show in the Connection pools card and are watched by anomaly detection like the others. A free connection is never counted, even while `mssql` checks it.
- `instrument.mssql` turns both off.

## v0.21.2

Anomaly detection, part 3 of 3: the evidence for why. Detection (0.21.0, 0.21.1) says what is unusual; investigation says what the data points to, and keeps the two apart.

### Added
- **Investigate an anomaly group:** "Investigate: the evidence for why" on every group (on the Anomalies page and the Overview) opens numbered facts (E1, E2, …), each with a link to where it comes from:
  - **what got slower, per request:** each step's own time before vs during, from sampled requests ("connection wait (postgres): 0 ms → 103 ms, +96 ms");
  - **what stands out** in the slow, failing or rate-limited calls (below);
  - how the members are tied, the releases that started serving around it, error groups first seen during it, and requests to open.

  The window before is up to an hour before the group started.
- **What stands out** (Logfire-style): the calls in question compared with the rest, by **release, instance, environment, tenant, user and route**. A value stands out when it is in most of the calls in question and rare in the rest (115/115 failing calls on 1.5.0, vs 355/1,727 completed calls). Advanced mode shows cards with both shares and a collapsible *Things we checked* (no users reported, every call has the same value, spread like normal). Simple mode shows one plain sentence with what to do, only when a value clearly stands out ("It only happens on version 1.5.0: roll back or fix that release."). On error groups (failing calls vs completed calls of the same routes) and anomalies (slow vs normal calls, failed vs not, 429s vs not, the period vs the one before).
- **Did a release fix this?** Each release that came after an error group appeared is judged on its own requests to the routes the error failed on, against the rate before it: **Fixed** (not once where about 3 or more were expected), **Rarer**, **Still happening**, **Too early to tell** (with how many more requests would tell) or not enough data. On the error page (one row per release, with both rates), as a tag in the Errors list ("fixed in 1.5.1"), and as a badge on the error in Simple mode.
- **Ask Obzeri explains with the evidence:** "Explain with Ask Obzeri" on the evidence; the assistant calls `list_anomalies` and `investigate_anomaly`, and its answer cites the facts.
- **MCP:** `list_anomalies`, `investigate_anomaly`, `what_stands_out` (an error group or an anomaly) and `did_release_fix`.
- **API:** `GET /api/anomalies/groups/:id/evidence`, `GET /api/anomalies/:id/standsout`, `GET /api/errors/:fp/standsout`, `GET /api/errors/:fp/fixes`, `GET /api/errors/fixes`.

### Changed
- **Anomalies are grouped on stronger ties only**, so unrelated routes of a busy app no longer chain into one large group:
  - in one app, a route joins a query or a pool only when it ran that query or waited on that pool; app-level signals (CPU, event loop, memory) join anything in their app;
  - across apps, the caller must be a route or job that actually called the other app, and the signals must fit (a slower callee can make its caller slower, failures cause failures, traffic follows traffic, 429s follow traffic).
- The demo runs shop-api 1.5.1 as a canary for the last 90 minutes: it fixes the coupon TypeError (shown as *Fixed in 1.5.1*) and keeps the N+1. Demo traffic is lower on weekends, as in its history.

### Fixed
- The Connection pools card's "waited most" link opened a route's page for a job.
- Ask Obzeri's setup text didn't mention Google Gemini.

## v0.21.1

Anomaly detection, part 2 of 3: anomalies that happen together. (0.21.2 explains them.)

### Added
- **Anomalies are grouped when they happen together**, so one incident reads as one thing, not six. When an anomaly opens, it's linked to the anomalies that **started within 10 minutes of it** (an anomaly open for hours, like a release's regression, doesn't absorb everything that starts while it lasts), when something ties them:
  - the same app ("same app, at the same time");
  - a route that **runs the query** that regressed ("GET /cart runs this query (100× in the window)");
  - a route that **waited on the pool** that saturated ("GET /cart waited for a connection 48× in the window");
  - a route of one app that **calls** the other app or one of its routes ("web's GET /page calls api's GET /data (120× in the window)").

  Linked anomalies share a group; an anomaly that links two groups merges them.
- **Each group shows:**
  - what started first, and a timeline of when each member started and how long it lasted;
  - each member's link and its evidence;
  - one sentence: "4 things became unusual together in shop-api. First, calls are waiting for a free database connection; then 3 routes got slower (GET /orders/:id, POST /cart/items, GET /cart)."

  When things start in the same minute, the deeper layer (a pool, a query, the process) is listed before the routes it slows. A group says what happened together and in what order, not why: that is for 0.21.2.
- **Where groups show:**
  - the Anomalies page (ongoing and over, each group as a card);
  - the Overview's "Unusual right now";
  - **Simple mode**, as one item per group with what to do;
  - the banner on a route, query or app, which says when its anomaly is part of a group, and which member started first.
- **App process signals:** **CPU**, **event loop delay** (p99) and **memory**, per app, against the same hour and weekday. They show on the Profiler too, so "CPU, event loop delay and latency rose in the same window" becomes one group.
- **One notification per group:** the Anomalies alert rule announces a group once (by its first member), and says "Back to normal: all 4 anomalies that happened together in shop-api, after 34 min" once the whole group is over. Untick "Anomalies that happen together" in the rule to be notified of each.
- **API:** `GET /api/anomalies/groups`.

### Changed
- The demo has a second incident: billing renders invoice PDFs on its event loop for the last 25 minutes, so its CPU and event loop delay jump and GET /invoices slows.

## v0.21.0

Anomaly detection, part 1 of 3: finding what is unusual, without rules. (0.21.1 groups anomalies that happen together; 0.21.2 explains them.)

### Added
- **Anomalies, found without rules.** Every minute, the last 15 minutes of every route, job, SQL statement and connection pool are compared with what is normal for it **at this hour on this weekday**: median ± 3 MADs over the same hour in past weeks, or past days, or (on a new install, more loosely) the last day's hours. What it watches:
  - **Latency** (p95), judged against past hours with **similar traffic**: a peak hour that is always slower isn't flagged.
  - **Failures**: failed requests, or failed job runs.
  - **Traffic**, up (a bot, a campaign, a client in a loop) and down (a busy route gone quiet while its app still reports).
  - **429s**: the share of requests rate-limited.
  - **Query regressions**: a statement's p95 per call.
  - **Connection-pool waits** (new, see below).
- **How anomalies open and close:** an anomaly opens after holding for 3 minutes and closes after 5 normal ones, so a blip never pages anyone.
- **Where anomalies show:**
  - **Anomalies** page in the sidebar (with a count): ongoing and finished, by signal, each with its value, how far from usual, the normal range, the version running and what it was compared with.
  - **"Unusual right now"** on the Overview.
  - A banner on the route, job or query concerned.
  - **Simple mode:** one plain sentence with what to do ("GET /orders/:id is much slower than usual for a Friday at this hour: 361 ms…, normally about 9 ms").
- **Anomalies alert rule:** fires when an anomaly opens and resolves when it's over, filtered by signal or app. It's created in-app for every project; add Slack, email or a webhook.
- **The app's own 429s:**
  - A `429 ×N` tag on each route in Requests.
  - A **Rate limited** card on Requests and on the route's page: 429s over time with release markers, the most limited users and tenants, and a verdict, either *a few heavy callers* (abuse, a bot or a retry loop: the limit is working) or *many light callers* (the limit may be too tight).
  - A **Rate limited** KPI on tenant and user pages.
  - Alert rules on the **share of requests limited** (threshold or anomaly) and on the **number of users limited**.
- **Connection-pool waits (Node SDK):** time spent waiting for a free database connection, before the query could start, is now its own span. It's recorded when it's 1 ms or more, with why it waited (pool full, or opening a connection), how many calls were ahead and the pool's size. Covered pools:
  - pg's `Pool`, and what runs on it: Drizzle, Kysely, Prisma's pg adapter and Neon.
  - mysql2 pools (checked against a stand-in of its pool here, not a live MySQL).
  - MongoDB.
  Turn it off with `instrument: { pools: false }`.
- **Connection pools card on Queries:** waits, the share of requests that waited, the longest queue, the pool size, p95 and worst wait, and the routes that waited most.
- **API:**
  - `GET /api/anomalies`
  - `POST /api/anomalies/detect`
  - `GET /api/ratelimited`
  - `GET /api/pools`
  - `/api/operations` rows carry `s429`; the tenant and user endpoints carry `rateLimited`.

### Changed
- Hourly roll-ups count 429s per route. On first start, the hours that raw data still covers are rolled up again, so baselines include 429s and pool waits from day one.
- The demo's 8 weeks of history take dependency and query profiles from before each app's release, so a release's regressions stand out against them.
- Card headers center the icon, title and subtitle on one line.
- Less space between each page's title and its first card (it was doubled).

## v0.20.7

### Added
- **An errors chart on the Errors page**, above the list: unhandled (red) and handled (gray) errors as stacked bars over the window, their share of calls, the change against the window before ("−50% since last period"), and the count of each. Drag across it to zoom in.
- **Search on the Errors page**, on the right of the list: matches the error class, message, route or job, app, or an exact fingerprint.
- **Status-code filters:** 400, 401, 403, 404, 409, 410, 422, 429 and 5xx, as chips under the list's header, each with its count in the window. Pick several to see errors with any of them; the chart follows too. Chips and search are kept in the URL (`/errors?codes=429,5xx&q=timeout`), so a filtered view can be shared.
- A **Status** column in the error list: the HTTP statuses each error answered with.
- On Overview, the **Failure rate (5xx)** card opens Errors filtered to 5xx, as the Requests card opens Requests.
- The API: `GET /api/errors?codes=429,5xx&q=…`, and `GET /api/errors/chart` for the chart's series, rate, trend and chip counts.

### Fixed
- The Gemini and model-list tests added in 0.20.6 now run with `npm test`.
- **`docker build` failed since 0.20.3** with `gyp ERR! not ok` on better-sqlite3. That module is only used by the SDK's Prisma and Drizzle tests, but the image's build step installed it and tried to compile it, and `node:22-alpine` has no compiler. The build step now skips install scripts, as the production step already did; nothing in the image needs them.
- CI now builds the Docker image and smoke-tests it on every push and pull request, not only when a release is tagged.

## v0.20.6

### Added
- **Google Gemini in Ask Obzeri:** pick **Google (Gemini)** in Integrations → Ask Obzeri and paste a key from Google AI Studio. The default model is `gemini-3.8-flash`; any Gemini model id works (e.g. `gemini-4-argon`). Tool calls, token counts and budgets work as with the other providers.
- `OBZERVER_AI_PROVIDER=gemini`, with the key from `OBZERVER_AI_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`.
- **The model field lists your models:** once a key is entered (or a local server's URL), Ask Obzeri asks the provider which models that key can use (Anthropic, Gemini, OpenAI, OpenRouter, Ollama, LM Studio) and offers them in a searchable list, the default first; speech, image and embedding models are left out. You can still type any model id, and if the list can't be fetched the field works as before and says why.

### Changed
- The privacy note under the Ask Obzeri box names Google when Gemini is the model.

## v0.20.5

### Added
- **Latest activity on a tenant's page:** its 20 newest requests and jobs, with the user, status, duration and error of each; a row opens its trace.
- **All {tenant} traces →** (and **Failed only** when some failed) open Traces narrowed to the tenant, so search and the All / Failed / > 1s filters work within its traffic.
- Traces takes `?show=failed`, `slow` or `distributed` from the URL, and says whose traces it shows when a tenant or user is picked.

## v0.20.4

One tenant's or one user's view of everything, and who called what.

### Added
- **A tenant filter in the top bar**, beside environment and application: "All tenants", then the busiest (tenants your app sets, then email domains). With one picked, every page counts only that tenant's requests and what they did:
  - Overview, Requests, Jobs, a route's page (stats, chart, executions, breakdown, "In database"), Traces;
  - Queries and outbound calls, through the requests that made them;
  - Errors (and their trend), Logs (through their trace), Users, the service map.
  Runtime, metrics and the profiler belong to hosts and aren't narrowed. The "usual" band (learned from all tenants) is left out, as with an environment filter.
- **A user filter**, the same way: a chip in the top bar with × to clear it.
- **Who called**, on every route's, query's (Prisma calls included) and outbound host's page: its tenants and users, busiest first, with calls, share, failure rate and p95, and how many calls came from signed-out visitors. Clicking one narrows the dashboard to them.
- **From the tenant page:** "See the dashboard as …" narrows everything to the tenant, and its operations open their pages narrowed to it. The same button is on a user's page.
- The API takes the same filter on every read endpoint: `?tenant=acme`, `&tenantGuessed=1` for an email domain, `?user=ann@acme.io`.

### Fixed
- Charts no longer list "Usual for this hour" and "Normal p95" in their legend when there's no usual band to draw (with an environment picked, and now a tenant or user).


ORMs and the drivers under them: Prisma, Drizzle, and five more database drivers, with no setup.

### Added
- **Prisma, any version, no setup.** Obzerver registers itself as Prisma's tracing helper (the hook `@prisma/instrumentation` uses), so nothing is installed or configured:
  - each Prisma call is a query of its own, named `User.findMany`, with the SQL it ran under it in the waterfall;
  - Prisma 7 (and 6.16+ with driver adapters) and older versions on the Rust engine are both covered; before this release, Prisma ≤6.15 showed no queries at all;
  - with an adapter (`@prisma/adapter-pg`, `-better-sqlite3`…), the driver underneath doesn't record the same query a second time.
- **Prisma on the Queries page:** one row per Prisma call, pilled `Prisma · PostgreSQL`, with calls, p95, failures, rows and N+1 as for any query. Its page has a **SQL it runs** card: each statement behind the call, how often per call and its share of the time, each opening its own page. The SQL a Prisma call ran is counted under the call, not again on the list, and "In database" counts the SQL's time only once.
- **N+1 in Prisma calls:** `Payment.findFirst` 12 times in one request is called out, with the fix in Prisma's terms (`findMany({ where: { id: { in: ids } } })`, `include`, `createMany`).
- **Prisma errors explained:** `P2002 Unique constraint failed on the fields: (`email`)` instead of Prisma's multi-line message, and Prisma's codes sort into the error kinds (unique, not found, connection, timeout…).
- **Five more drivers**, each query with its values taken out, rows and errors:
  - **postgres.js** (`postgres`): version 4 through its diagnostics channel, version 3 patched;
  - **better-sqlite3**: prepared statements (`run`, `get`, `all`, `iterate`) and `exec`;
  - **@libsql/client** (Turso): `execute` and `batch`, on files, HTTP and WebSockets;
  - **@neondatabase/serverless**: `Pool`/`Client`, and `neon()` over HTTP, recorded as the query it carries rather than an outbound call;
  - **@planetscale/database**: `execute`.
- **Drizzle** (and Knex, Kysely, TypeORM, Sequelize, MikroORM): their queries are the drivers' queries, now labelled with the ORM that sent them (`Drizzle · SQLite`), from where the call came from (one look per statement shape). Drizzle's N+1 hint points at `inArray()` and `with: { … }`.
- **Demo data:** an Express app on Prisma (with an N+1 loop and duplicate sign-ups) and a Fastify app on Drizzle and Turso.

### Fixed
- **Double-quoted names kept in SQL:** `"User"."email"` was taken for a value and turned into `?` (in the SDK and for OpenTelemetry statements), which hid table names in Drizzle's and Prisma's SQL. Double quotes are values only in MySQL now.
- **Queries named by their table when quoted with a schema:** `` `main`.`User` `` and `"public"."orders"` are named `SELECT User` and `INSERT orders`.
- **gRPC in ESM apps:** `import` of `@grpc/grpc-js` wasn't routed to the instrumented copy, so ESM apps recorded no gRPC calls.

## v0.20.2

### Changed
- **New form controls (shadcn/ui):** every dropdown is a shadcn Select (keyboard and type-ahead, grouped options, a check on the chosen one) instead of the browser's own, and dates are picked from a calendar: the custom time window (date and time; future days can't be picked) and an issue's due date.
- **Toasts and dialogs instead of browser popups:** messages show as toasts at the bottom center (shadcn's Sonner): a test notification's result, an issue whose ticket couldn't be made. Every "are you sure?" is a dialog in the dashboard's style, with the action named on its button (Delete, Revoke, Rotate, Disconnect…) and in red when it destroys something. Deleting a project asks for its slug to be typed in the dialog.
- **Clear button on every field:** text, number, password and search fields and text areas show an × once they hold something. In searches applied with Enter (Logs, Traces, simple Logs), clearing also drops the applied search.

### Fixed
- Runtime page: with several instances, the legend no longer runs over the card title; it wraps under it.
- Demo data: a checkout that fails because the inventory service is down now carries its error (`14 UNAVAILABLE`), like every other failed request.

## v0.20.1

.NET and other OpenTelemetry apps get the rest of the picture: logs, metrics, the Runtime page, and SQL Server queries grouped like Node's.

### Added
- **OTLP logs** (`/v1/logs`): each record is a log line of its app, with its level (from the severity number or text), its logger (the scope: the .NET category, the Python logger name) and its trace and span, so logs show under their request. Message templates are filled in from their values (`Order {OrderId} placed` reads `Order 42 placed`), the values are kept as fields, and .NET's `{OriginalFormat}` is dropped. Secret scanning runs on them like on Node logs.
- **OTLP metrics** (`/v1/metrics`):
  - **.NET runtime** on the Runtime page, from the `System.Runtime` meter (.NET 9+) or `OpenTelemetry.Instrumentation.Runtime`: CPU (user and system), working set, GC heap, collections and pause time.
  - A **Thread pool** section for .NET apps in place of the event loop: queued work items and threads. The execution page's "Host at the time" shows the thread pool too.
  - **Custom metrics**: counters (per interval), histograms (count, sum, min, max), gauges, and UpDownCounters as additive gauges. Cumulative series are turned into per-interval values on the server. HTTP, database, RPC and runtime metrics from instrumentation libraries are left out; traces already cover them.
- **SQL from OpenTelemetry apps, normalized on the server:** strings (`N'…'` included), numbers, hex, `@p0`/`$1` parameters, `IN` lists and multi-row `VALUES` become `?`, and the query is named by verb and table (`SELECT Orders`, brackets and schema dropped; `EXEC dbo.Proc` for procedures), the same way the Node SDK names them. EF Core's queries group into one per shape.
- **SQL Server:** shown as SQL Server (from `microsoft.sql_server`, `mssql` or `sqlserver`), with rows returned when sent. A failed query that only carries an error number gets its meaning (`1205` deadlock, `1222` lock timeout, `2627`/`2601` duplicate key, `547` foreign key, `515` null, `-2` timeout, `18456` login failed…), and SQL Server's messages sort into the error kinds (deadlock, unique, lock wait, not null, permission, connection).
- **[Connect a .NET app](docs/dotnet.md):** packages, `Program.cs`, the environment, what shows where, custom metrics, users and tenants. ASP.NET Core is labelled as a web framework.

### Changed
- `/v1/metrics` and `/v1/logs` store what they receive instead of answering with a warning.
- OpenTelemetry database spans are named by verb and table instead of the full statement; the statement (without values) is on the query's page.

## v0.20.0

More protocols and databases: gRPC as a third kind of request, and MongoDB as a first-class database. Both with no setup.

### Added
- **gRPC, served:** every method an app serves with `@grpc/grpc-js` is traced, in all four call styles (unary, server streaming, client streaming, bidirectional). It shows on Requests in a new **gRPC** tab beside HTTP and GraphQL, named `GRPC package.Service/Method`, with its own charts (OK, rejected, failed).
  - The **status code** is the one the call ended with: the callback's error, an error emitted on the stream, or CANCELLED when the client goes away. Codes are shown by name. `NOT_FOUND`, `INVALID_ARGUMENT`, `ALREADY_EXISTS`, `FAILED_PRECONDITION` and the like count as rejections; `UNAVAILABLE`, `INTERNAL`, `UNKNOWN`, `DEADLINE_EXCEEDED`, `DATA_LOSS` and `UNIMPLEMENTED` as failures. Each call keeps the HTTP equivalent gRPC's gateway uses, so alerts, SLOs and failure rates work unchanged.
  - **Messages** received and sent are counted per call; the request message's shape is kept like a body's (and the message itself with `http.capture.body: 'always'`).
  - A method's page shows its gRPC status codes by name; a call's page shows its service, call style, messages and code.
- **gRPC, called:** every outbound call (all four styles) is a span to the target (`GRPC inventory:50051`), ended by the call's final status, and shows on Outbound HTTP like any host: endpoints by method path, gRPC codes by name, callers, slowest calls, grouped errors. A traceparent goes in the call's metadata, so a call between two apps is one trace. The SDK adds its interceptor in front of the client's own, which keep working.
- **MongoDB:** the official driver (6) and Mongoose (on its own copy of the driver) are recorded with no setup, from CommonJS and ESM. Each command is a query named like `find orders`, its statement the command's shape with values as `?`: `orders.find({ status: ?, total: { $gt: ? } }).sort({ createdAt: -1 }).limit(?)`, `orders.aggregate([{ $match: … }, { $group: { _id: $customerId, … } }])`. Sort orders and `$field` references are kept; the driver's handshake and session housekeeping are left out.
  - Everything the query pages have: callers, slowest calls, documents returned per call, failures grouped by kind (E11000 duplicate key as unique, timeouts, connection), and N+1 callouts that suggest `$in` or `$lookup`.
  - Statements are laid out to read: chained calls on their own lines, a pipeline one stage per line, operators and field references coloured.
- **OpenTelemetry:** gRPC server spans (`rpc.system=grpc`) land on the gRPC tab with their status code; gRPC client spans are outbound calls; MongoDB spans are named by command and collection.
- `instrument: { grpc: false }` / `{ mongodb: false }` turn either off.

### Changed
- The HTTP tab and its charts leave out gRPC calls, as they leave out GraphQL operations; the Overview still counts every request.
- The demo has an inventory service: gRPC on MongoDB, called by the shop's product pages (GetStock) and checkout (ReserveStock, with out-of-stock rejections, duplicate reservations and the occasional database timeout), and watched by a server stream. The shop keeps its reviews in MongoDB.

## v0.19.4

Finishing the query pages: what failed and why, how much each query returns, loops called out in words, and how database-bound each route is.

### Added
- **Errors, grouped and named:** on a query's or host's page, failed calls grouped by message with values taken out (ids, quoted values, addresses), each named by kind: deadlock, lock wait, timeout, unique, foreign key, not null, connection, syntax, permission, server error. Click one to open the latest failed request. Span error messages (already redacted in the app) are now stored.
- **Failures on the Queries list**, with their rate.
- **Rows per call** on a query's page (average, p95, max) and on its slowest calls, from the row counts pg and mysql2 report.
- **N+1 in words:** on a query's page, which requests and jobs run it in a loop, how many times per execution, how much of their time it takes, and how to batch it (`order_id IN (…)` for SQL, MGET or a pipeline for Redis). On a route's or job's page, a callout names the database or outbound calls it makes 10 or more times per execution, each linking to its page.
- **In database** on Requests and Jobs: the share of each route's or job's time spent in database calls.

### Changed
- On a query's page, the median moves under the average, making room for rows per call.
- The demo's queries report rows; checkout's stock update sometimes deadlocks, search sometimes hits the statement timeout, and invoices sometimes violate their unique constraint.

## v0.19.3

Outbound HTTP gets what queries got in 0.19.2, and both lead to real requests.

### Added
- **A page per outbound host** (click a row on Outbound HTTP): calls, failures, rejections (4xx, with 429 rate-limiting called out), average, p95, p99, max and calls per execution; calls and latency over time with release markers; status codes; the requests and jobs that call it; and its slowest calls.
- **Endpoints:** calls to a host are grouped by method and path, with ids replaced: numbers, UUIDs, long hex values and prefixed ids like `pi_3NxA9bC2…` become `:id`, so `/v1/payment_intents/:id/confirm` is one row however many payments go through it.
- **Status codes are stored** for outbound calls (SDK and OTLP). 4xx is shown as rejected, apart from failures (5xx, and no answer: timeouts, refused connections, DNS). The Outbound HTTP list gets 4xx and total-time columns and a rate-limited tag.
- **Slowest calls** on a query's page and a host's page: the 10 slowest, each with the request or job it ran in and how long that took. Click one to open its trace with the waterfall.
- **"Where the time goes" links out:** on a route's or job's page, database and outbound rows open their query or host page.

### Changed
- The Queries page keeps its tab (Database / Outbound HTTP) in the address, so going back from a host lands on Outbound HTTP.
- The demo's checkout now creates and confirms a Stripe payment intent, with occasional declines (402) and rate limits (429); the inventory sync looks up stock per item and sometimes times out.

## v0.19.2

Every database query gets its own page.

### Added
- **Query page:** click a query on the Queries page to open it. The statement (with a copy button), calls and calls per minute, failures, average, p50, p95, p99, max and total time, calls per request or job (max in one, highlighted as an N+1 suspect), and calls, failures and latency over time with release markers. Its address is stable, so it can be shared.
- **Called from:** on the query's page, the requests and jobs that run it: calls (and their share of all calls), calls per execution and the most in one, average, p95, failures, total time, and how much of those executions' time was spent in this query. Click one to open that route or job.

### Changed
- Rows on the Queries page open the query's page instead of expanding in place.

## v0.19.1

pino and Winston logs reach Obzerver with no setup.

### Added
- **Winston, automatically.** Every Winston logger (`createLogger`, the default logger, children) is forwarded: the message after the logger's format (`%s` interpolated, colours removed), metadata and `defaultMeta` as fields, and the request or job it was written in, even when Winston processes the entry later. Only levels a transport actually prints are sent. `http`, `verbose`, `silly` and the syslog levels map to the standard ones (`crit` → fatal, `warning` → warn). The app's own output is unchanged.
- **pino, automatically.** Any pino logger is forwarded without spreading `obzerver.pino()` into its options: children, custom levels and Fastify's logger included, with ESM imports too. Inside a request the printed line gets a `traceId` field, as `obzerver.pino()` did. Fastify's own "incoming request" / "request completed" lines aren't sent, since the request is already traced. `obzerver.pino()` still works and nothing is sent twice.
- `instrument: { pino: false }` / `{ winston: false }` turn either off; `forwardLogs: false` turns off all of them.

### Changed
- **A request's JSON body reads like VS Code:** keys, strings, numbers and `true`/`false`/`null` in their own colours, brackets coloured by depth, `[REDACTED]` dimmed. Each object and array has a +/− box to fold it; a folded one shows how many keys or items it holds (click to unfold), and the header has expand all / collapse all next to Copy. Bodies over 200 values start with the top two levels open. Copy still copies the whole body.
- **JetBrains Mono now ships with the dashboard** (self-hosted, no outside font request): code, bodies, routes and ids look the same on every machine, instead of falling back to each system's own monospace font.

## v0.19.0

Less noise from busy requests, gauges that add up correctly across instances, and one command to connect an app.

### Added
- **`npx @obzerver/node init`** connects an app: it installs `@obzerver/node` with your package manager (from the lockfile), adds `import '@obzerver/node/register'` as the first line of the entry file (`require()` for CommonJS, after a shebang and `'use strict'`), writes `OBZERVER_ENDPOINT`, `OBZERVER_SERVICE` and `OBZERVER_KEY` to `.env` without overwriting values that are there, and git-ignores `.env`. It finds the entry file from `--entry`, `main` (mapping `dist/x.js` back to `src/x.ts`), the `start`/`dev` script, or the usual names. Running it again changes nothing; `--dry-run` shows the plan. The command is also installed as `obzerver-node`.
- **`@obzerver/node/register` reads `OBZERVER_*` from `.env`** in the working directory when the environment doesn't set them. Only `OBZERVER_*` lines are read; the environment always wins.
- **Gauge kinds:** `metrics.gauge(name, labels, { kind: 'additive' | 'ratio' | 'peak' })` says how values from several instances combine: summed, averaged or the highest. Metric cards, charts and `custom_metric` alerts use it, and the badge shows it (GAUGE · SUM, GAUGE · RATIO, GAUGE · PEAK). The server now tells instances apart, so two instances of a service no longer overwrite each other's gauge in a bucket. A gauge without a kind is averaged, as before.
- **`maxSpans`** (default 10,000 per request or job): spans past it are counted, not kept. At most 2,000 spans are sent after collapsing. A request's page says how many spans were left out.
- **`skipSpans`:** a list of status codes or a function `({ method, route, status, durationMs }) => boolean`; matching HTTP requests are counted, timed and alerted on as usual but send no spans. The page says so ("left out (skipSpans)").
- **`setOperationId(name)`** names an HTTP request by its operation instead of its route (JSON-RPC, `/api/:action`). The method stays; names are cut to 255 characters and at most 100 distinct ones are used per process.

### Changed
- **Span collapsing goes deeper:** the children of collapsed spans are collapsed too (an N+1 loop inside a loop becomes two spans, not hundreds). Failed spans are always kept.

## v0.18.5

### Changed
- **Logs:** a line's time is underlined on hover and shows the full date and time in a tooltip, like every "time ago" (on a request's page too, where it shows "+1.00ms").
- **Logs:** "Volume by level" is taller (180px, from 120px) and sits closer to the page title.
- "trace →" reads **"See trace →"**, in Logs and in an error's occurrences.
- **Alerts:** a rule's name and description are the link to edit it (underlined on hover); the pencil button is gone. An SLO's rule opens its SLO.
- **The alert rule editor is a timeline of four steps:** Definition (name, what to watch, application, route), Condition, Notify and Silence window. Each opens like an accordion (opening one closes the others; the open one is a tinted card, title and fields together) and shows a summary on its right: "Unusual vs. its baseline over 15m", "In-app · 2 emails · opens an issue", "Muted daily 22:00–07:00 UTC". "What to watch" is grouped by family; Enabled sits next to Save.
- **Email recipients are chips**, with an × to remove one. An address becomes a chip on Enter, comma, space or blur, and Backspace removes the last one. An invalid address shows in red, and the rule won't save until it's fixed. The SLO editor uses the same field.
- Dialogs are announced as dialogs to screen readers (`role="dialog"`).

## v0.18.4

What a request carried, on its page. This release is v0.18.4-alpha01 and v0.18.4-alpha02 together (details below).

### Highlights
- **Request details** on every HTTP request's page, like the GraphQL operation card: the route params (`id = 1969` for `/products/:id`), the query string as a table, and the body, with a copy button. The card is titled "Request details" with the method and path beside the title, and lists Services in trace, Spans, Route and Status.
- **The body's shape on every request**, recorded by the SDK (`http.requestDetails`, on by default): its keys and value types without values, so you see what a client sent without storing customer data. It's shown when the body itself isn't recorded.
- **The full body on every request, opt-in:** `http.capture.body: 'always'` (redacted, 4 KB). `body: true` still records it on failed or slow requests only.
- **Layout:** the three cards at the top sit side by side at the same height; with a body, Request details takes two columns and the other two cards stack beside it.
- Everything is redacted inside your process before it's sent, and the server limits what it stores.

## v0.18.4-alpha02

### Changed
- **Request details live in the request's card.** For an HTTP request the card is titled "Request details" with the method and path beside the title, and lists Services in trace, Spans, Route and Status, then the route params, query and body. Kind, Method and Path are no longer rows: the kind is obvious and the method and path are in the subtitle. Jobs and GraphQL keep the "Request" card as it was.
- When the body is recorded, only the body is shown, with a **copy button**. The body's shape (keys and types) appears only when the body itself isn't recorded, with how to turn recording on.
- **The top of a request's page:** three cards side by side at the same height. When the request has a body, Request details takes two columns and the other two cards stack beside it (Compared with this route on top, Host at the time under it).

## v0.18.4-alpha01

### Added
- **Request details** on a request's page, like the GraphQL operation card has for GraphQL: method, path, route and status, the **route params** (`id = 1969` for `/products/:id`), the **query string** as a table, and the **body's shape**, its keys and value types without the values, coloured by type:
  ```
  { cartId: string, couponCode: string | null, items: [{ productId: number, quantity: number }] }
  ```
  Recorded on every HTTP request by the SDK (`http.requestDetails`, on by default), redacted in the process; objects up to 30 keys and 5 levels, arrays as their elements' shapes, at most 2,000 characters.
- **The full body on every request**, opt-in: `http.capture.body: 'always'` (or `{ always: true, maxBytes }`), redacted and cut at 4 KB. `body: true` still records it on failed or slow requests only. Without it, a write's page says how to turn it on.
- The demo's requests carry params, query strings and, for `POST /checkout`, `/cart/items` and `/auth/login`, a body.

## v0.18.3

### Added
- **Custom metrics: KPIs and List tabs.** KPIs (the default) shows a card per metric:
  - its type badge, its value and its applications (and how many series);
  - counter: the sum in the window, with a bar for its share of the all-time total ("this window · 8.9K all time");
  - gauge: the latest reading, summed over series ("latest reading · 1m ago");
  - summary: the average and how many values;
  - a smooth sparkline in the type's colour, ending in a dot at the newest value.

  Clicking a card opens the **List** tab (the 0.18.2 view) on that metric, scrolled to and briefly highlighted, with its chart and series. The tab and the metric are in the URL (`?view=list&metric=orders_created`), so links and Back work.
- `GET /api/metric-cards`.
- The demo reports more metrics (`cache.hit_ratio`, `emails.sent`, `payments.declined`, `invoice.render_ms`).

### Changed
- **Metric type badges have colours:** counter violet, gauge green, summary amber, in both tabs.

### Fixed
- The demo's counters were 0 at its traffic level (each minute's share was rounded down); the fraction now carries over to the next minute.

## v0.18.2

### Added
- **Tenant page** (`/tenants/:id`; `?guessed=1` for a tenant from the email domain), opened from a tenant in Users → By tenant, the Tenant column of the user list, a user's page and an incident's tenants:
  - **KPIs:** requests, failure rate, p95 latency, active users and errors (with open incidents), each against the previous period of the same length. Failure rate and p95 also against all tenants ("1.3× all tenants (0.62%)"), in color when worse.
  - **Requests over time** with failures, and **last seen** (at any time, not only in the window).
  - Its **operations** (calls, failure rate, p95), **users** and **errors**, paged; open **incidents** from those errors.
- `GET /api/tenants/:id[?guessed=1]`.

### Changed
- In Users → By tenant, a tenant's row opens its page (before, it filtered the user list). "(no tenant)" has no page.
- An incident's `tenants` are `{ name, guessed }` (before, names only).
- **Clickable KPI cards** (a tenant's Active users, which opens the Users list filtered to the tenant; Unhandled errors and Jobs on Overview) get a brighter background on hover, besides the pointer, and open with Enter or Space. The line under a KPI's number is a little smaller (11px).
- Tenant page, failure rate: the tenant's failed count sits next to the rate (none at 0%), and the line under it gives all tenants' rate and failures: "3.6× all tenants (1.79%, 6 failures)", or at 0% "all tenants: 1.78% (6 failures)", never in red. Below average reads "48% below all tenants (90.2ms)".

### Fixed
- **Tests ran old server code after a newer zip was unpacked over a built folder.** The server built with `tsc -b`, which treats its output as up to date when the sources are older than it, and unpacked files keep the zip's older dates, so `dist` stayed at the old version and the 0.18 tenant tests failed against it. `npm run build` (and `typecheck`) now always compile the server from scratch (`--force`, a few seconds).

## v0.18.1

### Changed
- **Every "time ago"** in the dashboard ("5m ago", "Last seen", "First seen", "Deployed", "Updated"…) is underlined on hover and shows the full date and time in a tooltip: "Tue, Dec 1, 2026, 15:33:12 GMT+2". One `Ago` component for all of them.
- Tooltips near the edge of the screen move in instead of being cut off.

## v0.18.0

### Added
- **Tenants.** Users belong to the tenant your app says (organization, account, workspace), not only to an email domain:
  - SDK: the `http.getTenantId(req)` option and `obzerver.setTenant(id)` (for jobs too). With neither, `req.user.tenantId`, `tenant_id`, `orgId`, `organizationId` or `org_id` is used when present, like `req.user.id` for the user.
  - OpenTelemetry: the `tenant.id` attribute, on the request's span or any span of the request.
  - Stored with each request and error (`tenant_id`); the wire format has `tenantId` on traces and errors.
- **Users:** "By customer (email domain)" is now **By tenant**. A tenant's numbers count its requests, with or without a user, and its users. Requests without a tenant are still grouped by the user's email domain, marked *email domain*. Clicking a tenant lists its users.
- The user list has a **Tenant** column (with "+N" when a user acted for more than one), and the filter matches tenants too.
- The user page's subtitle names the user's tenants (or the email domain, marked), each linking to its users.
- Incidents list the **tenants** affected (`tenants` in `GET /api/issues/:id`, before `customers`).
- The demo's users belong to tenants (Acme, Globex…); every tenth user has none, to show the email-domain fallback.

### Changed
- `GET /api/users?groupBy=tenant` returns `{ tenant, guessed, users, calls, failed, failureRate, lastSeen }`; `groupBy=customer` still works and returns the same.
- **Upgrading:** the index the dashboard reads windows from gains `tenant_id`, so the first start after the upgrade rebuilds it once (about a minute per 10 million requests).

### Fixed
- Errors carry the request's user when it comes from `http.getUserId` or `req.user` (before, only from `setUser()`).
- Switching the Users list between users and tenants no longer shows the other list's rows for a moment.
- A process that opened a database file could not exit by itself (the background checkpoint thread kept it alive).

## v0.17.5

### Added
- **Sessions page** for a user (`/users/:id/sessions`, "All sessions (N) →" in the Activity replay header): every session in the window, newest first, in pages of 10 / 20 / 50. On large screens the page is 80% wide. Each session is a row like the replay's session headers; a click opens its actions under it, like an accordion (opening one closes the others; `?session=N` links to an open one).
- `GET /api/users/:id/sessions[?session=N]`.

### Changed
- **User page:**
  - **Last seen** at the top right: how long ago and the exact time, with a green dot while the user is active (under 5 minutes). It is the user's last action anywhere, not only in the window.
  - **Activity replay shows the latest 4 sessions**; the rest are on the sessions page.
  - Session headers are white and read "Session #4 · 4/6 11:24 (48m)": the session's number (counted from the oldest in the window), its start (day/month) and its length, with the number of actions on the right and a red badge with the failures at the end.
  - Sessions and the numbers above them (actions, failed, sessions) count every action in the window; before, only the newest 300.

## v0.17.4

### Changed
- **Users is paged too:** both lists (by user and by customer) have the same 10 / 20 / 50 pages, kept size and empty messages as Requests ("No users match the filter" when the filter is the reason).
- **Paged lists keep their size** (Requests, Jobs, GraphQL, Users). Changing page, filtering or a refresh no longer moves what is below:
  - with more than one page, every page takes the height of a full page; the rest of a shorter last page stays empty;
  - with one page, the list takes the height of the smallest page size that holds it (10, 20 or 50, at most the size chosen);
  - with no rows, the message ("No routes match the filters", with a hint to clear them) sits in that same space;
  - with fewer rows than a full page, the columns keep the widths of the last full page, so they don't shift sideways;
  - the footer (rows per page, the count, Prev/Next) is always there, also for short lists ("0 routes" when empty).
- With data in the window but none matching, the empty message says the filters are the reason, not that there were no requests.
- **Filter row:** the method filter sits at the start of the row and the duration and calls filters at its end.

## v0.17.3

### Added
- **Route suggestions in the Requests filter** (and Jobs, and GraphQL operations). As you type, up to 8 routes in the window whose name or app contains the text appear, busiest first, each with its method, app and calls; the typed part is highlighted. Up/Down and Enter, or a click, open the route; Esc closes the list. Typing still filters the table as before.
- **Logos on the Integrations page:** put a company's official logo in `packages/dashboard/public/logos/<id>.svg` (`github`, `linear`, `clickup`, `trello`, `jira`, `email`, `slack`, `webhook`, `ai`, `mcp`; see the README there) and its card shows it on a light tile. The initials show until the logo has loaded, and stay when there is no file. No logos ship with Obzerver: use each company's asset under its usage rules.

### Changed
- The initials badges are flatter (no border, a stronger tint).

## v0.17.2

### Added
- **Pages on the Requests and Jobs lists:** 10, 20 or 50 rows a page (20 by default; the choice is remembered in this browser), with Prev/Next and "11–20 of 134". Sorting covers every row, not just the page shown. Changing the tab, filter, method, ranges, app, environment or sort goes back to the first page. With 10 rows or fewer there are no page controls. This matters most for OpenTelemetry apps whose instrumentation sends no route, where every path is its own row.

### Changed
- **Numbers in tables start where their column title starts.** Before, the titles were left-aligned and the numbers right-aligned, so they didn't line up. Digits keep equal widths, and the share bars next to totals (Total time, Self / exec, Share of own time, Events) start at the same point on every row.

## v0.17.1

### Changed
- **CI runs on version tags** (`v*`) as well as on `main` and pull requests, and can be started by hand (Run workflow). The Demo workflow already ran on tags and by hand.
- **The demo on Render, too (optional):** a `render` job in the Demo workflow calls a Render deploy hook. Render builds the site from the repo itself; see "Live demo" in the README. It is off until you set `RENDER_ENABLED=true` (a repository variable) and the `RENDER_DEPLOY_HOOK_URL` secret.
- **Requests:** the HTTP / GraphQL tabs are smaller and sit closer to the title. The tab that isn't selected has a pointer cursor and a visible hover (background, border, text and count).

### Fixed
- **Live demo: an empty error box after a few minutes.** The browser stops an idle service worker and restarts it without the list of pages it mocks for, so /api requests went to GitHub Pages (404). The demo now tells the worker about the page again when the tab comes back, and if an /api answer comes from the network anyway, it does so and asks once more.
- **Error boxes are never blank:** with no status text (HTTP/2) and no `error` in the body, they show the body's `message` or the HTTP status.

### Changed (error boxes)
- Icon, message and a **Refresh stats** button, centered. The button reloads everything on the page and moves the time window to now, like the refresh button at the top.

### Notes
- **No "Run workflow" button?** GitHub shows it only when the workflow file on the repository's **default branch** has `workflow_dispatch`. Push this version to the default branch (`main`); if the default branch is another one, change it under Settings → General → Default branch. A workflow turned off under Actions has no button either.
- **Deploying the demo from a tag:** GitHub Pages only deploys from the default branch unless the `github-pages` environment allows it. To let tags deploy, add a deployment tag rule `v*` under Settings → Environments → github-pages → Deployment branches and tags.

## v0.17.0

### Added
- **OpenTelemetry in (OTLP/HTTP).** Apps instrumented with the official OpenTelemetry SDKs, in any language and including Next.js, report traces to `/v1/traces` with an ingest key (`OTEL_EXPORTER_OTLP_HEADERS=x-obzerver-key=…`). Protobuf (the SDKs' default) and JSON, gzipped or not. A small protobuf reader for the trace schema; no new dependency. Spans map to what the Node SDK sends:
  - a SERVER span is a request, named by its route (`http.route`, or `next.route`); a CONSUMER span is a job run;
  - under them, `db.*` spans are queries (with their statement), CLIENT `http.*`/`url.*` spans are outbound calls (by host), and the rest are methods, with own time computed;
  - `exception` events are errors, grouped by class and in-app frames, from Node, Python, .NET or Java stack traces (Python's innermost frame first);
  - the resource gives the app, version, environment, instance and runtime; the instrumentation scopes give the framework (FastAPI, Django, Flask, Next.js, ASP.NET Core, Express, Spring…), shown like the Node SDK's;
  - ASGI's per-message send/receive spans are left out of the waterfall.
- **Grouping a request's spans:** exporters send spans as they end, several exports at once, so a request is written 2 s after its own span comes, with every span of its trace that came by then. Spans with no request wait up to a minute, then are dropped. `/healthz` → `otlp` shows how many are waiting and dropped, and names the last few dropped.
- **Keys, limits and plans as for SDK apps:** ingest keys (`x-obzerver-key` or `Authorization: Bearer`), environment-limited keys (other environments' spans aren't stored and the exporter is told why), per-key rate limits, *busy, retry later*, and usage metering. When the plan refuses events, exporters get 429 with Retry-After.
- `/v1/metrics` and `/v1/logs` answer 200 with a partial-success warning (not stored yet), so exporters don't retry them forever.
- **Tests:** the official OpenTelemetry Node SDK, auto-instrumenting a real Express app over protobuf and JSON; decoding (protobuf and JSON give the same spans); mapping; late and early spans; keys and environments. Checked by hand with FastAPI (`opentelemetry-instrument`, Python SDK 1.45) and Next.js 16 with `@vercel/otel`.

### Changed
- An SDK with no version is shown without a trailing `@`.
- docker-compose defaults to `0.17`.

### Not yet
- OTLP metrics and logs, and the runtime view and profiler for OpenTelemetry apps.

## v0.16.0

The dashboard's read path rebuilt for large databases, with every number still exact. This release is v0.16.0-alpha01 and v0.16.0-alpha02 together (details below). Measured against 0.15.0 on the same 2.9 GB database: [docs/perf/0.16.0-alpha02.md](docs/perf/0.16.0-alpha02.md).

### Highlights
- **Pages 10–44× faster:** Overview over 24 h went from 11.0 s to 0.7 s, Requests over 24 h from 5.4 s to 0.12 s, a route page from 2.4 s to 0.13 s. Peak server memory went from 3.5 GB to 0.43 GB.
- **Simple home works on large databases:** in 0.15 it failed with "Maximum call stack size exceeded".
- **Ingest holds up while people browse:** at ~10k events/s with two people on the dashboard, ingest p95 went from 82.8 s to 3–4 s and `/healthz` p99 from 27 s to under 2.2 s. Peak throughput in the load ramp went from 11.1k to 20.1k events/s, with nothing lost.
- **Still exact:** the read path is tested against 0.15's own code for p50/p95/p99, counts and charts. One deliberate change: averages are now summed exactly, in microseconds; 0.15 could be 0.01 ms off on a rounding edge.

### Upgrading
- **First start:** builds a covering index and per-version and per-minute totals from the data already stored, once: about 30 s for a 3 GB database.
- **New settings:** `OBZERVER_READ_THREADS` (1), `OBZERVER_READ_CACHE_MB` (256), `OBZERVER_WAL_LIMIT_MB` (1024).
- **docker-compose:** the default image is now `0.16`.

### Known issue
- **Event-loop stalls under heavy load:** ingest and the dashboard together on 2 vCPUs can still hold up the event loop for up to about 2 s. The cause hasn't been found yet.

## v0.16.0-alpha02

The window cache. Numbers against alpha01 and 0.15.0: [docs/perf/0.16.0-alpha02.md](docs/perf/0.16.0-alpha02.md).

### Changed
- **A cache for the parts of a window that are over.** Windows are read in 5-minute slots. A slot wholly inside the window is kept in memory after its first read and reused while nothing in it changes. Ingest and retention bump a write mark per slot (`slot_marks`) whenever they write or delete an execution there, so a late batch or a retention pass makes the next read fetch that slot again. Only the window's partial first slot, its open last slot and changed slots are read from SQLite. The numbers come from the same rows, so they stay exact. Used by the overview, the requests and jobs lists, the HTTP/GraphQL charts and the route page. `OBZERVER_READ_CACHE_MB` caps it (default 256, least recently used out first; `0` turns it off).
- `npm run readbench` slides each run's window 5 s forward, like the dashboard's Live refresh, so the cache is measured as it is used.

## v0.16.0-alpha01

A pre-release: the dashboard's read path rebuilt for large databases, with every number still exact. Comparison with 0.15.0 on the same data: [docs/perf/0.16.0-alpha01.md](docs/perf/0.16.0-alpha01.md).

### Changed
- **Dashboard numbers are computed without loading rows into JavaScript.** A window's requests are read once from a new covering index (`traces_window`: every column the numbers need, so no table row with its JSON detail is touched) and handed over as compact columns (typed arrays, ~25 bytes a row instead of an object). Counts and sums are one pass; percentiles stay exact (nearest rank, as before): each group's values are laid out with a counting sort and sorted natively. One read of the window answers the overview's totals, chart and route tables. The index replaces `traces_kind_ts`.
- **Totals kept at ingest**, and taken back out exactly by retention and span pruning:
  - per app version: first/last execution, HTTP requests, executions with span trees and the span profile (calls and own time per query, outbound host and method). The release list and release verdicts no longer scan every execution and span of every version; a version's numbers are recomputed only when its data changes.
  - per route and minute: calls, own and total time per span name. A route page reads whole minutes from these and only the partial first and last minute from the spans.
- **Dashboard reads, long-term roll-ups and retention run in a worker thread** with its own SQLite connection (`OBZERVER_READ_THREADS`, default 1; `0` runs them inline). A slow page, an hour being rolled up or a retention pass no longer holds up ingest or `/healthz`. In-memory databases (tests, the browser demo) still run inline.
- **Retention deletes in slices** of 5,000 rows, each its own transaction, so ingest gets the write lock in between.
- **A cap on the write-ahead log** (`OBZERVER_WAL_LIMIT_MB`, default 1024). With reads on their own connection, a steady flood of writes could keep the log from ever starting over (gigabytes a minute). Past the cap, writes to that database pause for at most 2 s (batches wait in the queue, or are told to retry later; the event loop is never blocked) while the log is truncated. `/healthz` reports truncations, and the read worker's queue.
- Transactions start `IMMEDIATE`, and connections wait up to 10 s for each other (`busy_timeout`), now that two connections write.
- Averages and totals are summed as whole microseconds, so they are exact. 0.15 summed floats, and an average on a rounding edge could come out 0.01 off (about 1 group in 1,000).
- Upgrading builds the index and the totals from the data already stored, once, at the first start: about 30 s for a 3 GB database.

### Fixed
- Pages and MCP tools no longer fail with "Maximum call stack size exceeded" when a route has more than ~100,000 requests in the window, or a version has that many requests (0.15 took `Math.max` of every timestamp). The Simple home page hit this on large databases.

### Added
- `npm run readbench`: times every dashboard page on a large fixture database (built once, copied for every run, so two builds read the same data), with peak memory, then under ingest load; `--compare` prints two runs side by side. `npm run loadtest -- --server <cli.js>` load-tests another build.
- Tests that hold the new read path to 0.15's implementation (kept in the test as the reference) on seeded data across windows, apps and environments, and the kept totals to the raw tables through retention and pruning.

### Release
- The sidebar shows a pre-release's full version on one line under the wordmark.
- Pre-release tags (`v0.16.0-alpha01`) publish only their exact image tag; `latest` and `0.15` stay on the last stable release. docker-compose's default stays `0.15`.

## v0.15.0

### Added
- **GraphQL**, with no setup, for Apollo Server, Mercurius, graphql-yoga and graphql-http (graphql-js 16 and 17):
  - **Requests has two tabs, HTTP and GraphQL.** A GraphQL request is named after its operation (`QUERY GetOrders`, `MUTATION PlaceOrder`; anonymous ones by their root fields) instead of `POST /graphql`, with its own throughput and latency charts, a Type filter, and the same drill-down to executions.
  - **Resolver spans.** The SDK wraps graphql-js's `execute()`: one span for the operation and one per resolver the schema defines, nested by field path, so a field resolver that runs once per item collapses to `Order.items ×19` with its queries under it (the GraphQL N+1).
  - **Errors in the result count.** A resolver that throws fails the request even though HTTP says 200, with the error linked to the execution; client errors (`BAD_USER_INPUT`, `UNAUTHENTICATED`, `NOT_FOUND`, a 4xx thrown error) are recorded as handled. Queries that fail validation are still named after their operation when the framework parsed the body.
  - **The execution page** shows the operation, its query text (formatted; variables are never sent) and the errors in its result.
  - SDK options `graphql.captureDocument` and `graphql.resolverSpans`, and `instrument.graphql`.
  - MCP's `list_operations` takes `protocol: graphql | http`; `GET /api/operations?protocol=` and `GET /api/operations/series?protocol=`.
  - The demo data (and the live demo) has a GraphQL storefront on shop-api, including the 1.5.0 N+1 behind `Order.items` and a coupon resolver that fails behind an HTTP 200.
- **`npm run loadtest`**: a load test for the collector. It sends the demo shop's traffic as SDK-sized gzip batches from many simulated apps at stepped rates (or one long soak) while the dashboard is read. It reports throughput, ingest latency percentiles, pushbacks, errors, dashboard read latency by page, `/healthz` p99 and server memory, finds the highest sustained rate and the limit, and checks that every event the server accepted was counted.
- **Load shedding.** Past capacity (`OBZERVER_INGEST_QUEUE` batches waiting, default 100, or event-loop lag over `OBZERVER_SHED_LAG_MS`, default 500 ms), `/v1/ingest` answers `429` *busy, retry later* with `Retry-After` before reading the body. The SDK keeps the batch and sends it again, so overload delays data instead of losing it, and memory and the dashboard stay in bounds. `/healthz` reports the queue, lag and pushbacks.

### Fixed
- Span self time now leaves out every descendant inside the span, not only direct children, so a span whose work continues in nested spans after its own children returned (GraphQL operations) no longer shows that time as its own.

### Changed
- **Group commit.** Ingest batches are queued and written together: one transaction per project per flush, with a savepoint per batch, so a failing batch is undone alone. Flushes yield after 150 ms, so the dashboard keeps getting turns.
- **WAL checkpoints run in a worker thread** (`OBZERVER_BACKGROUND_CHECKPOINT`, on by default). SQLite's automatic checkpoint used to run inside a commit on the event loop. The log is cut back to 64 MB when it starts over.
- A 64 MB SQLite page cache, temp tables in memory, and prepared statements reused for every query.
- Measured on a 2-vCPU box shared with the load generator: peak ingest went from ~7,000 to ~11,000 events/s, and at 40 batches/s p95 went from 8.8 s to about 2 s. Under 8× overload nothing was lost: every pushed-back batch was delivered on retry.

## v0.14.0

### Added
- **Live demo site** (`packages/demo`, published to GitHub Pages at kfiross.github.io/obzerver): a static site that runs the dashboard and the real server in the browser, behind a Mock Service Worker, like the NestJS Observe demo. SQLite runs as WebAssembly in memory, the server's Node modules are replaced by small browser stand-ins, and every `/api` call the dashboard makes is answered in the page. It generates 24 hours of the demo shop on load and keeps adding traffic every minute; Ask Obzeri uses a scripted model that runs the real tools. `npm run demo` and `npm run build:demo`; `.github/workflows/demo.yml` deploys it.
- `generate()` (the demo seeder) takes `release` and `staging` options, so live top-ups keep the release where it was.

### Changed
- The dashboard works under a sub-path (router `basename` and status-page links follow Vite's `base`).

## v0.13.0

### Added
- **Cost control for Ask Obzeri** (Usage → Ask Obzeri). The assistant runs on your own model key, so:
  - **Tokens are counted** from what Anthropic or the OpenAI-compatible endpoint reports on every call (estimated when a local model reports none), per day, project and model. Each answer shows its tokens, and its cost once you enter the model's prices per million tokens.
  - **Tokens per question** (default 150k): past it, the model is asked to answer with what it has, and the answer says it stopped early.
  - **Daily and monthly budgets**, in tokens or dollars. When one is used up, new questions get a `402` until 00:00 UTC or the 1st; the panel shows why, and the rest of the dashboard keeps working.
  - **Questions per hour per signed-in browser** (default 30), `429` with `Retry-After` past it.
  - Up to five **thresholds** of the monthly budget, each emailed once a month.
- `usage` event in the `/api/ai/ask` stream; `GET`/`PUT /api/ai/usage`; `aiBlocked` in `/api/meta`; `get_usage` also reports the assistant's tokens.

### Changed
- Fewer earlier messages go back to the model with each question (default 6 instead of 8, each cut to 1,500 characters), since they are re-sent on every step.

## v0.12.0

### Added
- **Usage in Observability Events**, metered the way NestJS Observe meters it: one event per request, background job run, error, log entry or trace span an app reports. Events add up (a request through three of your own methods, with two log lines and one error, is seven events). Database-query and outbound-HTTP spans, runtime samples and custom metrics don't count. Counted per UTC day, project, app and environment; data already stored is counted on the first start after the upgrade.
- **Plans**: Self-hosted (the default: no allowance, your own retention, everything on), Free (300k events, 3 days, no logs, alerts or SLOs), Pro (25M, 30 days, logs and alerts), Scale (200M, 90 days, plus SLOs) and Enterprise (your own allowance and retention). Set with `OBZERVER_PLAN` on first start or from the Usage page. Retention follows the plan; past 7 days, fast successful executions lose their span tree and slow or failed ones keep it.
- **Past the allowance.** Free reduces detail in stages: after 30k events in a UTC day most waterfalls pause until midnight, past 300k most traces arrive without spans, and at 600k new telemetry is refused with a `429` until the 1st. Server errors, failed jobs and anything slower than 1 s keep full traces. Pro, Scale and Enterprise collect overage within **spend controls**: spike protection (on for Pro, and for the first month on Scale), a monthly overage budget, and pause/resume. While paused, server errors, failed jobs, runtime and custom metrics continue unbilled.
- **Usage page** (sidebar → Usage): the month against the allowance with a projection, events per day, the plan table to switch plans, spend controls, up to five **quota-notification thresholds** emailed once a month, and the breakdown by project and app. A banner on every page says when data is being held back, Simple mode's Settings shows the plan in plain words, and pages a plan doesn't include show a lock.
- API: `GET`/`PUT /api/usage`, `POST /api/usage/pause` and `/resume`; `usage` in `/api/meta`. MCP and the assistant get `get_usage` (29 tools), and their log, alert and SLO tools follow the plan.

### Changed
- The SDK drops a batch the collector refuses for the plan (`429` with `"usage": "refused"`) instead of queueing it, logs why once, and waits for `Retry-After`.

## v0.11.5

### Added
- **What each app runs on, where you pick and read apps.** The SDK already detected the web framework and libraries (`express@5`, `fastify@5`, `pg`, `mysql2`, `ioredis`, `bullmq`, cron); now the dashboard shows them:
  - **App picker** (Simple and Advanced): each option reads *shop-api · Express 5*, and the selected app shows its badges next to the picker (Advanced: framework and libraries; Simple: the framework only).
  - **Services page**: a card per app on top, with its badges (*Express 5*, *PostgreSQL*, *Redis*), Node version, instances, environments and whether it is reporting. Each row's application carries its framework badge.
  - **Simple mode → Settings → Your apps**: badges instead of the raw list.
- The web framework is the prominent badge (Express white, Fastify blue), libraries are quieter. Hover a badge for what the SDK reported.

### Fixed (logo)
- **Wordmark letters sit on one line.** In the sidebar the wordmark landed on a half pixel, so the round tops of "erver" blurred 1–2px lower than the flat z. The wordmark now snaps to whole pixels (whole-pixel x-height, baseline on a pixel row, whole-pixel position in both sidebars), so every letter shares the same top and baseline.
- **Brighter z in the sidebar logo.** At sidebar size the z's thin strokes made the brand red (#FF3D7F) look darker than in the banner, so small sizes of the wordmark use a lighter red (#FF5C93). The sign-in page's large wordmark keeps the banner's exact colour.

## v0.11.4

### Changed
- **Sign-in page with the brand banner.** Above the password card are the large logo, the wordmark and *Know your app is healthy. Zero-config observability for Express and Fastify.*: the banner from `docs/brand/obzerver-banner.png` at half size, drawn live so it stays sharp. The password field has a visible label, and on phones the logo scales down to fit.

## v0.11.3

### Fixed
- **Cut-off text with the Ask Obzeri panel open.** Pages chose their columns by window width, not by the space they had, so KPI titles and card headers were truncated ("Re…", "Wher…") when the panel took 480 px. Layouts now follow the content area's width: the Overview's six KPI tiles become three, and the charts and lists stack.

### Changed
- **New logo: Z-pulse.** A heartbeat line that draws the Z of ob**z**erver, in white on the pink-to-violet brand gradient. The wordmark is *obzerver* in Space Grotesk with a pink z (#FF3D7F).
  - In the dashboard sidebar (Simple and Advanced), the sign-in page and the favicon. At small sizes the line is drawn thicker so it stays readable.
  - The dashboard draws the wordmark from the same outlines as the brand files, so it matches the banner exactly, letters on one baseline, with no font to load.
  - The README opens with a banner: the logo, the wordmark and the line *Know your app is healthy* (`docs/brand/obzerver-banner.png`). The SDK's README (the npm page) shows it too, from GitHub.
- The sidebar logo uses the banner's proportions (the word at about 0.7× the mark, a small gap). In Advanced, the *Express · Fastify · version* line stays under the wordmark.
- `docs/brand/`: `obzerver-mark.svg`, `obzerver-logo-dark.svg`, `obzerver-logo-light.svg` (wordmark converted to outlines, so it renders without the font), `favicon.svg` and `obzerver-banner.png` (2400×1350).

## v0.11.2

### Changed
- **Advanced top bar is now two rows**, because the search box had been squeezed to a sliver.
  - First row: the Simple/Advanced switch, a wide trace search (up to 560px), Ask Obzeri, Live and refresh.
  - Second row, labelled *Showing*: environment, application and time range.
  - The mode switch keeps its labels even with the assistant open.
- **Production is green** in the environment picker (staging yellow, development blue).

### Fixed
- The visible start of a key (`obz_live_Ab12Cd…`) was cut in the wrong place when the random part of the key contained an underscore. Keys still worked, but the prefix shown in the list didn't match the key.

## v0.11.1

### Added
- **Environment filter.** A picker next to the app picker (Simple and Advanced) narrows every view to one environment, such as production or staging.
  - Covers overview, requests, jobs, traces, errors, logs, queries, functions, outbound calls, users, profiler, custom metrics, service map and Simple mode.
  - It appears once apps report from more than one environment, and the choice is kept in the URL (`?env=staging`) like the app and time range.
  - Environments get a colour: production pink, staging/QA yellow, development blue.
  - The app picker then offers only apps that report from that environment.
- **The same app can report from several environments.** Telemetry rows now store their environment (`OBZERVER_ENV`, else `NODE_ENV`), where only the app's last-seen environment was kept before. `/api/meta` lists `environments` and which apps report from each.
- **API and MCP:** every windowed endpoint takes `env=`, MCP tools take an `environment` argument, and `list_services` shows each app's environments.
- **Demo:** a small staging copy of shop-api, so the picker has something to switch to.

### Notes
- Rows stored before 0.11.1 take their app's environment on first start.
- Baselines (*usual*), long-term history, releases, alerts, SLOs and secret leaks still cover all of an app's environments. With an environment picked, *vs usual* comparisons are hidden instead of mixing environments, and windows older than raw retention use raw data only.

### Fixed
- Overview crashed when there was neither a usual baseline nor a previous window to compare with.

## v0.11.0

Security: no open dashboard by default, rate limits, keys stored as hashes, read-only API keys and ingest keys limited to one environment.

### Upgrading
- **Keys and the MCP token are converted to hashes on first start.** Apps and agents keep working with their current key and token. They are no longer shown in full anywhere: the dashboard and `obzerver keys` show the first characters. If you don't have a key written down, rotate it (or create a new one) and copy it then.
- **`obzerver start` and the Docker image no longer serve an open dashboard.** Without `OBZERVER_PASSWORD`, a password is generated on first start, printed once (`docker logs`) and kept as a hash. Set your own with `OBZERVER_PASSWORD`, or a new one with `obzerver password`. Listening on localhost (`HOST=127.0.0.1`) still needs none. `OBZERVER_PASSWORD=off` keeps the old behaviour. `createServer()` used as a library is unchanged unless you pass `requirePassword: true`.

### Added
- **Generated dashboard password** (see above). Passwords are compared by hash, and sessions are signed with the password's hash, so changing it signs everyone out.
- **Rate limits** (in memory, nothing to configure), answering `429` with `Retry-After`:
  - 10 wrong passwords per 15 minutes per address.
  - 30 wrong ingest keys, read keys or MCP tokens per 10 minutes per address.
  - `OBZERVER_INGEST_RATE` telemetry requests per second per ingest key (default 20, bursts of 10×, `0` = off), checked before the body is read.
  - 10 requests per second per read key (bursts of 120).
- **`OBZERVER_TRUST_PROXY`**: only proxies on loopback and private networks may set `X-Forwarded-For` by default (it was any). Without this, a client could fake its address to get around the per-address limits.
- **Read keys** (`obz_read_…`): `Authorization: Bearer obz_read_…` reads the HTTP API without the dashboard password, for scripts, CI and your own dashboards.
  - GET only, and only the key's own project. Naming another project is refused.
  - Never settings, keys, projects, alert rules (they hold webhook URLs) or the assistant.
  - Ingest keys can't read, and read keys can't send telemetry.
- **Ingest keys limited to one environment**: a key created for `production` refuses telemetry from an app reporting another environment (`OBZERVER_ENV`, else `NODE_ENV`) with a clear `403`.
- **Expiry** (30 days, 90 days, 1 year or never) and **rotation** (a new key with the same settings, and the old one stops) for every key.
- **Settings → API keys** replaces the ingest-keys table: kind, environment, expiry and last use. A new key is shown once with ready-to-copy usage. The setup snippet creates a key for you instead of showing an existing one.
- **Integrations → MCP server**: the token is shown once when made, and the copy-paste commands fill it in.
- CLI: `obzerver keys create [--kind ingest|read] [--name] [--env] [--days] [--project]`, `obzerver keys revoke <id>`, `obzerver mcp-token`, `obzerver password [--set]`. `obzerver keys` lists keys with kind, prefix, environment, state and last use.
- SDK: on `429` it keeps the batch and waits for `Retry-After` before sending again; that isn't counted as a failure. `401`/`403` are logged once (with the collector's reason), not on every batch.
- New project: the response (and the dialog) carries its ingest key and MCP token, once.
- Screenshot `api-keys.png`; README section *Security and API keys*.

### Changed
- `docker-compose.demo.yml` sets the password `demo`.
- README: the *current limits* line about being single-tenant was outdated (projects exist). It now says what's missing: user accounts, roles, SSO.

## v0.10.2

### Fixed
- **Hundreds of type errors in the server** (`Property 'id' does not exist on type '{}'` in `src/ingest.ts` and others) when it was type-checked or built before the SDK. The server takes its wire types from `@obzerver/node`, whose `.d.ts` files exist only once the SDK is built. In a fresh checkout, `tsc -p packages/server`, `npm run build -w @obzerver/server`, `npm run typecheck` or the editor turned every SDK type into `{}`. Now:
  - `npm install` / `npm ci` build the SDK right away, through a root `prepare` script that is skipped when the sources aren't there yet, as in the Docker dependency layer.
  - The server's tsconfig references the SDK project (`composite`), and the server builds with `tsc -b`, so building or type-checking the server builds the SDK first.
  - `npm run typecheck` builds what it needs in order instead of assuming `dist/` exists.
- Docker: the production `npm ci` runs with `--ignore-scripts`, so the new `prepare` script never runs without TypeScript installed.
- Build info files (`dist/.tsbuildinfo`) are left out of the published packages.

## v0.10.1

### Added
- **Releases in Simple mode**, a new sidebar item between Alerts and Metrics. It's the same address as Advanced's Releases, in plain words:
  - **The latest deploy of each app** gets a card with a verdict: *Looks good*, *Made things worse*, *Works, but behaves differently*, *Too early to tell* or *First version we have seen*. Each card has a one-line reason, when it was deployed (hover for the exact time) and how many requests it has served.
  - **Before vs after** against the previous version: requests failing, the slowest requests, average speed, memory used, memory growth (a leak is called a leak) and CPU. Each is coloured when it got clearly worse or better.
  - **New errors in this version**, each opening its error, and **what changed in the code** in words: new database queries, queries that run more often, slower calls, new outside services, endpoints that stopped getting traffic.
  - **What to do** for a bad deploy: roll back to the previous version, fix the new errors, ship the fix. Plus **Ask Obzeri** about it, and **Full comparison in Advanced**.
  - **Earlier deploys** fold into a list you can expand. Without any versions, the page explains how deploys get tagged: CI and hosting providers are picked up automatically, otherwise `OBZERVER_VERSION`.
  - Deploys in Home's *What changed?* and the *Roll back* to-do open this page on that release.
- API: `GET /api/simple/releases`.
- Screenshot `simple-releases.png`.

## v0.10.0

### Added
- **Simple mode**: a second way to use the dashboard, for people who ship apps without an ops background (vibe coders, indie devs) and just want to know if their app is healthy. It's the default for new visitors.
  - **Simple / Advanced switch** at the top of every page. Each browser remembers its choice. `?mode=advanced` in a link switches it, and `OBZERVER_DASHBOARD_MODE=advanced` makes Advanced the server's default.
  - **Short sidebar**: Home, Alerts, Metrics, Logs, Settings, and Ask Obzeri. Friendlier time ranges (Last hour, Today, 7 days) and no trace search or live/pause controls.
  - **Home answers five questions**:
    - *Is my app healthy?* A verdict (healthy, a few things to look at, something is broken, all quiet) and a one-line reason. A strip of the period coloured by failures. Four vitals in plain words: requests working, speed, traffic and server load, each next to what's usual for this time.
    - *What broke?* Secrets leaking into logs, apps that stopped reporting, crashes with how often they happened and how many users they hit, failing endpoints and jobs, and SLOs missing their goal. Security problems are listed first.
    - *What changed?* Deploys, with whether each made things better or worse and why. New kinds of errors, and traffic, speed and failures compared with usual.
    - *What should I do?* Up to five actions, most urgent first, each with steps: stop logging a password and rotate it, roll back a bad release, fix the top crash, check an app that went quiet, speed up the slowest endpoint, get told about problems by email or Slack. Crashes come with **Copy fix prompt**, a brief with the error and the code around it for Cursor, Claude Code or Copilot.
    - *Ask Obzeri*: a question box with suggestions built from what's going on. Every item has an **Ask** button that opens the assistant with the question already asked.
  - **Alerts as switches**: *my app goes down*, *errors suddenly jump*, *my app gets slow*, *a new kind of error shows up*, *a password or key leaks into logs*, *background jobs start failing*. One email address and Slack webhook for all of them, a **Send a test** button, what's firing right now and recent alerts in plain words. Each switch maps to an ordinary alert rule, so Advanced shows and edits the same rules.
  - **Metrics**: four charts with a sentence on what each means. Traffic against usual, speed against its normal range, failed vs rejected requests, and CPU and memory of the busiest instance. Your own counters and gauges appear as tiles.
  - **Logs**: one search box, *Everything / Problems only / Errors only*, levels as words, and a click to open the request that wrote the line or ask Obzeri about it.
  - **Settings**: your apps and whether they're reporting, zero-code setup first, the dashboard mode, Ask Obzeri setup, and privacy and data retention.
- **Ask Obzeri in Simple mode** answers in plain words ("the slowest requests" instead of "p95"), ending with next steps.
- **`get_health` MCP tool** (28 tools): the same health check for Claude Code, Cursor and the assistant, which now starts broad health questions with it.
- API: `GET /api/simple`, `GET|PUT /api/simple/alerts`, `POST /api/simple/alerts/test`. `/api/meta` returns `defaultMode`.

### Changed
- Advanced's top bar gains the mode switch. The trace search box now gets the free space instead of an empty spacer.
- Screenshots: four Simple mode shots (`simple-home`, `simple-alerts`, `simple-metrics`, `simple-logs`) lead the README.

## v0.9.0

Version bump: everything up to v0.8.11 rolled into the 0.9 line.
- The image's minor tag is now `ghcr.io/kfiross/obzerver:0.9`.
- `docker-compose.yml` defaults to the newest 0.9.x.
- No functional changes.

## v0.8.11

### Changed
- **Ready to self-host from the published image**:
  - The image is `ghcr.io/kfiross/obzerver` (tags `0.8.11`, `0.8`, `latest`, for amd64 and arm64), carrying the repository as its OCI source.
  - `docker-compose.yml` now pulls that image, so a user needs only that one file: `curl -O …/docker-compose.yml && docker compose up -d`. `OBZERVER_VERSION` pins a version.
  - Building from a checkout moved to `docker-compose.build.yml`.
- **Release workflow**: optional Docker Hub publishing alongside GHCR. Set the `DOCKERHUB_IMAGE` variable and the `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` secrets. The same tags are pushed, and the README becomes the Docker Hub page.
- `repository`, `homepage` and `bugs` added to every package, so npm links to GitHub.
- README: real image name, update/pin/build instructions, and what to set up for production.

## v0.8.10

### Changed
- **Dashboard builds with Vite 8** (was Vite 6):
  - Vite 6.4 → **8.3.8**, `@vitejs/plugin-react` 4 → **6.3**, Tailwind and `@tailwindcss/vite` → **4.3.5**.
  - Production build: about **8s → 0.7s**. Bundle: 991 → 961 kB (gzip 279 → 265 kB).
  - `vite.config.ts` uses `import.meta.dirname`, ready for Vite's native config loader.
  - Vite 8 needs Node 20.19+ or 22.12+. The project already requires 22.18+.

## v0.8.9

### Changed
- **Docs**:
  - All README screenshots retaken on this release.
  - New screenshots: Requests, Ask Obzeri, Secrets in logs and Integrations.
- `npm run screenshots` (`scripts/screenshots.ts`) seeds a demo and retakes every screenshot. It runs on each release.
- **Top bar with Ask Obzeri open**: the Ask button keeps only its icon and the range buttons become a compact list, so nothing is cut off on a 1440px screen.
- MCP `get_operation` no longer includes the chart band, so answers stay under the assistant's tool-result limit.

## v0.8.8

**Secrets in logs.** A password, token or key that reaches a log line or an error message is redacted on both sides, and raises a critical alert and issue that names the place in the code.

### Added
- **SDK** (`@obzerver/node`):
  - Reports every secret it redacts in a log line or an error message: rule, route or job, logger, level, trace, and a redacted example. Never the value. Each place is reported at most once a minute, with a count.
  - New rules:
    - Passwords in `key: value` and JSON form.
    - Connection-string passwords.
    - GitHub, Stripe, Slack and Google keys.
    - `client_secret`, `access_token` and similar values.
  - Card numbers now need a card prefix and a Luhn check. Placeholders are ignored.
  - Shared detector exported as `@obzerver/node/secrets`.
- **Server**:
  - Scans logs (message and attributes) and errors (message and stack) on arrival and redacts before storage, as a safety net for older SDKs or `redaction: false`.
  - Groups leaks by place (service, source, rule, logger, route or job).
  - A new place opens a **critical issue** and fires the new **Secret leaked into logs** alert at once. The alert is added to every project, and can be edited or disabled.
  - A place marked fixed that leaks again is reopened and alerts again. Ignored places stay quiet.
- **Dashboard**:
  - **Diagnose → Secrets in logs**, with a red badge.
  - A red banner on the Overview.
  - For each place: a redacted example, occurrences with traces, *Mark fixed* / *Ignore*, and a link to the issue.
- **API and MCP**:
  - `GET /api/secrets`, `GET/POST /api/secrets/:fingerprint`.
  - `openSecrets` in `/api/meta`, `secrets` in `/api/overview`.
  - MCP `list_secret_leaks`, also used by Ask Obzeri.
- **Demo**: v1.5.0 of shop-api ships a debug line that logs failed logins with the password.

### Fixed
- Span error text and span attributes (e.g. an outbound URL with a token in the query string) were sent without redaction.

## v0.8.7

### Added
- **Requests and Jobs charts**:
  - The normal range for each hour, as on the Overview and route pages: *Normal p95* band, *Usual for this hour* line.
  - **Release markers** for the apps on the page.
- **Filters on Requests and Jobs**:
  - **Method**: GET, POST, PUT, PATCH, DELETE, each in its own colour, several at once.
  - **Mean duration** over the window (≥ / ≤ ms).
  - **Calls** (or Runs) in the window (≥ / ≤).
  - Filters live in the URL, so a filtered list can be shared. The title shows "N of M routes". *Clear filters* resets them.
- `/api/overview` includes `jobBand`.

### Fixed
- Search and filter inputs: the magnifier icon overlapped the text (input styles now sit below utilities, so `pl-8` applies). This affected every input with an icon.
- Release markers did not show on bar charts.

## v0.8.6

### Added
- **Releases compare runtime**:
  - Each release now also shows, per instance and against the previous release: heap used, **heap growth (MB/hour)**, RSS, CPU utilization and event-loop p99.
  - Heap that keeps climbing after a release (at least 5 MB/hour, more than 3× the previous release, over at least an hour) is reported as a **memory leak**. The release becomes a **Regression**, even when errors did not rise.
  - Memory, CPU and event-loop shifts are listed as evidence.
  - MCP `get_release_verdict` and Ask Obzeri get the same.
- **Exact deploy time**: hovering a release's "Deployed" time (and "Served from") shows the full date and time with seconds and time zone.

## v0.8.5

### Added
- **Releases on the Profiler**:
  - Every chart marks when a release of the app first reported: a dashed line labelled with the version.
  - Hovering that point says "Release 1.5.0 deployed HH:mm".
  - A leak or CPU jump that starts at a deploy is visible at a glance.

### Fixed
- The last time label on Profiler charts was cut off on day-long windows.

## v0.8.4

### Changed
- **Profiler**:
  - **Each instance has its own colour**, the same in the Instances table and in the charts that compare instances. With all instances selected, Memory utilization, CPU utilization, Event loop delay p99 and Event loop utilization draw one line per instance, so the odd one out stands out.
  - The **Running around…** table is always there. Until you click a point, it shows what ran at the worst event-loop delay in the window. Click any point on a chart to look at another moment.

## v0.8.3

### Changed
- **Profiler**:
  - **Instances** table moved to the top.
  - Charts show their **Y axis** (MB, %, ms) and **X axis** (HH:mm, plus MM/DD when the window spans days).
  - GC pauses appear in the Memory legend.
  - Section and page descriptions reworded.

## v0.8.2

**Profiler redesign**, closer to how NestJS Observe presents runtime health.

### Added
- **Sections**:
  - **Memory**: what the heap holds, and whether it gives it back.
  - **CPU**: how much of the machine the process takes.
  - **Event loop**: how long callbacks wait for their turn.
- **Memory**: heap used, heap total and RSS on one chart, with GC pauses as ticks along the bottom.
- **Memory utilization**: the tighter of *heap used ÷ V8 heap limit* and *RSS ÷ container memory limit*. The tooltip says which one.
- **CPU utilization**: CPU ÷ the container's CPU quota (or the logical CPUs).
- **CPU**: CPU time split into **user** and **system** (ms per second).
- **Every card**:
  - The change since the previous period (relative, or in percentage points for utilizations), shown only when the previous period has samples.
  - An **AVG** badge on utilizations.
  - A tooltip with every value. Click a point to see what ran there; **shift+click pins a point** and the tooltip then shows the difference from it.
- An **instance picker**. With all instances, memory and CPU time are summed (the app's footprint), and utilization and event-loop delay show the busiest instance.
- **SDK** (`@obzerver/node`): runtime samples now carry CPU user/system time, logical CPUs, the container CPU quota and memory limit (cgroup v1/v2, or `process.constrainedMemory()`), and the V8 heap limit.
- **API**: `GET /api/runtime/view?service=&instance=`. MCP `get_runtime` adds `cpuUtil` and `memUtil`.

### Notes
- Utilization and CPU time need `@obzerver/node` 0.8.2. Older SDKs keep working; those cards then explain what is missing instead of guessing.

## v0.8.1

### Added
- **Custom time window**:
  - A calendar button next to the range buttons opens a picker with any from/to and presets: today, yesterday, same day last week, last 14/30/90 days.
  - Also a **30d** range.
- **Windows older than raw data**:
  - Overview, Requests, Jobs and route pages answer from the long-term roll-ups, plus raw data for the newest hour. Nothing is counted twice.
  - A note shows when this is the case.
  - MCP `list_operations` gets the same.
- **All routes** buttons on *Where time goes* and *Slowest routes* open Requests sorted by total time or by p95, keeping the window. Requests accepts `?sort=`.

### Fixed
- **Absurd changes on the Overview** (e.g. "+28950%" requests). Changes now compare with the same window on earlier weeks (or days), from history. The previous window is used only when raw data covers it.
- Baselines and bands read per-service totals: about 5–10× faster on the Overview.

## v0.8.0

**Long-term memory.** Obzerver now remembers how each service behaves over months, not just the last few days, so neither you nor the agent starts from zero in an incident.

### Added
- **Hourly roll-ups**:
  - Every finished hour is summarised per route/job (by release), database, Redis, outbound host, service method, SQL statement (top 50 per service), error group (by release) and runtime.
  - Kept for `OBZERVER_HISTORY_DAYS` (400): hourly for `OBZERVER_HISTORY_HOURLY_DAYS` (90), then daily.
  - Latency is stored as mergeable log-bucketed histograms (~5% accuracy).
  - Runs every 5 minutes per project, and always before raw retention, so nothing is lost.
  - On upgrade, the raw data already stored is rolled up on first start.
- **Seasonal baselines**:
  - "Normal" for a route, job, dependency or service: the same hour on the same weekday over the last 8 weeks, or the same hour over the last 14 days.
  - The result is an expected value plus a robust range, with the basis stated.
  - Not enough history is reported as such.
- **Dashboard**:
  - The normal range on Overview and route charts (normal p95 band, usual calls per bucket).
  - A **Usual** strip on routes and jobs.
  - "Usual at this hour" and "N× usual" on executions.
  - **Settings → Long-term history**: period, oldest data, size.
- **Season-aware anomaly alerts**:
  - A jump that happens at this hour every week is not an anomaly.
  - Messages say what is usual.
  - `seasonal: false` turns this off per rule.
- **MCP and Ask Obzeri**:
  - `get_baseline`: what is normal now or at any time, for routes, jobs, databases/hosts and methods.
  - `get_history`: daily history for months, per-release stats, error groups over time, runtime.
  - The assistant checks the baseline before calling something unusual, and uses history for anything older than raw retention.
- **API**: `GET /api/baseline` and `GET /api/history`. `/api/overview` and `/api/operation` include `band`, and `/api/operation` and `/api/executions/:id` include `usual`.
- **Demo**: `--seed` also fills 8 weeks of history, so baselines show right away.

### Changed
- `OBZERVER_RETENTION_DAYS` now only governs raw data. Long-term summaries have their own period.

## v0.7.0

**Ask Obzeri.** Ask questions about your telemetry in the dashboard and get answers you can check.

### Added
- **Ask Obzeri panel**:
  - An **Ask Obzeri** button next to *Live* in the top bar (⌘I / Ctrl+I) opens a side panel. The page stays usable beside it.
  - Ask in any language. Suggested questions to start from.
  - The investigation streams live: each tool the model calls, with its arguments, row count and time.
  - Every answer shows a summary, **confidence** with its reason, the **time range**, an **evidence** table, **Open in Obzerver** links (executions, traces, errors, routes, releases, issues), the **data sources** and follow-up questions.
  - The conversation is kept per project for the browser session. Stop, new chat.
- **Answers are checked by the server, not trusted**:
  - The model can only call the read-only MCP tools on the current project and must end with a structured answer.
  - Sources and time range are taken from the calls that ran.
  - Links whose ids never appeared in a tool result are dropped. Evidence must cite a tool that ran.
  - Confidence is lowered when anything was removed. An answer that read no data is always low.
  - What was removed is shown under the answer.
- **Models**: Anthropic (default `claude-sonnet-5-5`) or any OpenAI-compatible endpoint (OpenAI, OpenRouter, a gateway, Ollama and other local servers without a key).
  - Set up in **Integrations → Ask Obzeri**, with Test.
  - Or with `OBZERVER_AI_PROVIDER`, `OBZERVER_AI_API_KEY`, `OBZERVER_AI_MODEL`, `OBZERVER_AI_BASE_URL`. These are also in `docker-compose.yml`.
- **API**:
  - `POST /api/ai/ask` (Server-Sent Events).
  - `GET/PUT /api/settings/ai`.
  - `POST /api/settings/ai/test`.
- Releases page: `?service=&version=` opens a specific release, so answers can link to it.

### Changed
- The top bar shrinks with the panel open, so its controls stay visible.

## v0.6.0

**Projects.** One server, several products, clients or teams, kept fully apart.

### Added
- **Projects**:
  - Each project has its own apps and data, ingest keys, alerts, SLOs, issues, status pages, issue trackers (with their webhooks) and MCP token.
  - Server-wide: the dashboard password, SMTP and retention.
  - **One SQLite file per project**: the main file is the *Default* project, the others are `projects/<slug>.db`. Isolation holds by construction, and deleting a project deletes its file.
  - **The ingest key decides the project**, so the SDK is unchanged. Two projects can have an app with the same name.
  - **MCP tokens are per project**: an agent only sees the project its token belongs to.
  - Webhook URLs carry the project (`/api/integrations/<project>/github/webhook`). The old URLs keep working for the default project.
  - Status page addresses are unique across all projects and served from the right one.
  - Background work (alerts, fix verification, ticket sync, auto incidents, retention) runs per project.
- **Dashboard**:
  - A project switcher at the top of the sidebar.
  - A **Projects** page: create (shows the new ingest key and start command), rename, delete with typed confirmation.
  - The project lives in the URL (`?project=`) and every link keeps it. Switching project remounts the app, so nothing from the previous project is left on screen.
  - Setup & settings names the project its keys belong to.
- **API**: `GET/POST /api/projects`, `PATCH/DELETE /api/projects/:slug`. Other API calls choose the project with the `x-obzerver-project` header or `?project=` (default: `default`).
- **CLI**: `obzerver projects`; `obzerver keys` lists every project, `--project <slug>` narrows it.

### Changed
- An existing database becomes the default project as is: same data, same ingest keys, same MCP token, same webhook URLs.
- Links in alert notifications and tickets include `?project=` for non-default projects.

### Fixed
- Dashboard links could carry a query parameter twice (for example two `service=`) when the target link set it too. The link's own value now wins.

## v0.5.0

**ClickUp and Trello join GitHub and Linear.** Each works the same way: create a ticket from an issue (or automatically for alert-opened issues), with two-way status and verification results posted back.

### Added
- **ClickUp**:
  - Tasks are created in a list (paste its URL or id) with the full telemetry context in markdown.
  - A task moved to a status of type *closed* or *done* starts verification.
  - A failed fix moves the task back to the list's first *open* status, with a comment showing the evidence.
  - Resolving the issue here moves the task to the first *closed* status.
- **Trello**:
  - Connect with an API key and token, then pick the board, the list for new cards and a **done list**. The done list is preselected when a list is called Done.
  - A card moved to the done list starts verification. Moving between work lists changes nothing.
  - A card archived outside the done list closes the issue without verification.
  - A failed fix moves the card back to the new-cards list.
- Both sync by polling (`OBZERVER_TICKET_SYNC_SECONDS`). Env configuration: `OBZERVER_CLICKUP_TOKEN` + `_LIST`, `OBZERVER_TRELLO_KEY` + `_TOKEN` + `_LIST` + `_DONE_LIST`. `OBZERVER_TRACKER_AUTO_CREATE` accepts `clickup` and `trello`.
- Integrations has **ClickUp** and **Trello** tiles and pages. "Create in …" buttons and the New issue picker list every connected tracker.

### Security
- Masked secrets in settings responses showed the first and last 4 characters, which revealed most of a short token. They now show at most the last 4 characters, and nothing for secrets shorter than 16.

## v0.4.1

**A dedicated Integrations page.**

### Added
- **Integrations** (sidebar, `/integrations`): every integration in one catalog, grouped as **issue trackers** (GitHub Issues, Linear, Jira marked as coming soon), **notifications** (Email, Slack, Webhooks) and **AI agents** (MCP server). Each tile shows its status at a glance.
- A page per integration (`/integrations/github`, `/linear`, `/email`, `/slack`, `/webhook`, `/mcp`):
  - **GitHub / Linear**: connection, an "open tickets automatically for alert-created issues" toggle, and status sync with the webhook details.
  - **Email**: the SMTP form plus the alert rules that send email.
  - **Slack / Webhooks**: step-by-step setup (they are set per alert rule), the JSON payload, and the rules that use them.
  - **MCP**: Claude Code and `mcp.json` configs, token rotation, and the tool list.

### Changed
- **Setup & settings** keeps app setup and ingest keys, plus a compact row of integration statuses linking to the new page.
- Links that pointed at Settings for SMTP or trackers now go to Integrations.
- The setup snippet no longer suggests `serviceVersion: process.env.GIT_SHA` (it is inferred since 0.3.4), and mentions automatic `*.service.ts` / `*.repository.ts` instrumentation.

### Fixed
- A status-page test failed at some times of day: seeded demo traffic could legitimately open an automatic incident on another component. The assertions now look at the component under test only.
- The demo's release `1.5.0` showed **Changed** instead of **Regression** at some hours of the day: in quiet hours the seeded coupon bug (11% of checkouts) was too small for the 5xx significance test. It now fails 20% of checkouts and reads as a regression at every hour. The verdict logic itself is unchanged.

## v0.4.0

**Issues connect to GitHub and Linear.** The ticket is where the team works; Obzerver stays the part that knows whether the fix worked.

### Added
- **Issue tracker integrations** for **GitHub Issues** and **Linear** (Setup & settings → Issue trackers, or env vars):
  - **Create a ticket** from any issue (*Create in GitHub / Linear*), when creating an issue, or automatically for issues opened by alerts (`autoCreate`).
  - The ticket body carries the error, where it happened, occurrences and affected users, the release that introduced it, the stack trace (collapsible on GitHub), and a link back to the issue.
  - **Two-way status:**
    - A ticket that is closed or completed starts verification.
    - A reopened ticket reopens the issue.
    - Canceled or not-planned tickets close the issue without verification.
    - Resolving the issue in Obzerver closes the ticket.
  - **Verification reports back:**
    - "✅ Verified fixed" when the fix holds.
    - When the error returns, the ticket is reopened (Linear: the team's first unstarted state) with the evidence.
    - A note after 7 days without a conclusion.
  - Status syncs by **polling** every 2 minutes (`OBZERVER_TICKET_SYNC_SECONDS`), so it works with no public URL. **Signed webhooks** make it instant: GitHub HMAC-SHA256 with a generated secret, Linear's signing secret with replay protection. Webhooks never need the dashboard password.
  - Settings mask tokens. Env-configured trackers are read-only in the dashboard. Repo URLs are accepted (`https://github.com/acme/shop` → `acme/shop`).
  - `OBZERVER_GITHUB_API_URL` points at GitHub Enterprise.
- Issues list has a **Ticket** column; the issue page has a **Ticket** card (state, sync now, unlink).
- MCP `list_issues` includes the linked ticket.
- Existing databases get the new issue columns through an in-place migration.

### Changed
- The background verification pass reports what changed, so trackers and other consumers can react.

### Security
- The MCP token is compared in constant time (it was a plain string comparison).

## v0.3.4

**Service classes and releases with no config, as in NestJS Observe.**

### Added
- **`autoInstrument`**: classes exported from `*.service.{ts,js,…}` and `*.repository.{ts,js,…}` files are timed method by method, with no `instrument()` call. Works for ESM `import` (TypeScript included, Node.js 22.15+) and for `require()`. Each method shows as `OrdersService.list` in Services.
  - Use your own globs with `autoInstrument: ['src/domain/**/*.ts']` or `OBZERVER_AUTO_INSTRUMENT=…`.
  - Turn it off with `autoInstrument: false` or `OBZERVER_AUTO_INSTRUMENT=false`.
  - `node_modules` never matches.
  - Run with `debug: true` to see which classes were picked up.
- **Release inference** for `serviceVersion`, in NestJS Observe's order:
  1. `OBZERVER_VERSION`
  2. a CI or platform commit: GitHub Actions, GitLab, Vercel, Render, Railway, Netlify, Cloudflare Pages, Heroku, Koyeb, Bitbucket, CircleCI, Buildkite, Drone, CodeBuild, or `GIT_COMMIT_SHA` / `GIT_SHA`
  3. the commit checked out in `.git`, read directly with no git binary. Works with packed refs, detached HEAD, worktrees and submodules.
  4. a container revision (`K_REVISION`, `CONTAINER_APP_REVISION`)
  5. `version` in package.json

  Full SHAs are shortened to 12 characters and every value is capped at 50. `serviceVersion: false` reports none. `debug: true` logs where the version came from.

### Changed
- The **Functions** page is now **Services** (`/services`; `/functions` redirects), matching NestJS Observe. The Traces column that counted applications is now "Apps".
- `examples/express-shop` keeps its classes in `shop.service.ts` and no longer calls `instrument()`.

### Fixed
- `instrument()` on a class that extends a built-in (`Error`, `Map`, …) also wrapped the built-in's methods, such as `Error.prototype.toString`, for the whole process. Wrapping now stops at built-in prototypes.

## v0.3.3

### Changed
- **OPTIONS requests (CORS preflights) are no longer traced by default.** Browsers send one before many cross-origin calls, so they used to double the request count of an API behind CORS and pull average latency down. They are skipped for Express, Fastify and plain `http` alike, with no trace, no spans and nothing sent.
  To record them again:

  ```ts
  init({ tracePreflights: true }) // Set to true to record OPTIONS preflight calls
  ```

  or set `OBZERVER_TRACE_PREFLIGHTS=true` for the zero-code `--import @obzerver/node/register` setup.

## v0.3.2

**The server ships as a Docker image.**

### Added
- **Production Dockerfile**: multi-stage build on `node:22-alpine`; the runtime holds only the server, dashboard and production dependencies. Runs as the non-root `node` user, stores data in the `/data` volume, has a `HEALTHCHECK` and OCI labels (version, revision), and stops cleanly on `SIGTERM`.
- **`GET /healthz`**: `{ ok, version, uptime }`, or 503 if the database can't be read. It's outside `/api`, so it works without the dashboard password (Docker, Kubernetes probes, load balancers).
- **`.dockerignore`**, so host `node_modules`, builds and databases never enter the build context.
- **`docker-compose.yml`** for production: the server with every setting as an env var (`OBZERVER_PASSWORD`, `OBZERVER_SMTP_URL`, …), a named volume and `restart: unless-stopped`.
- **`docker-compose.demo.yml`**: the full demo in one command (Obzerver + Express shop + Fastify billing + Postgres + Redis + traffic generator), using health-based start order.
- **`examples/Dockerfile`**: one image for both example apps and the traffic generator.
- **GitHub Actions**:
  - `ci.yml` builds, type-checks and tests (with Redis) on every push and PR.
  - `release.yml`, on a `v*.*.*` tag: tests, builds the image, smoke-tests it (healthy, dashboard served, not root, clean stop), then pushes `linux/amd64` + `linux/arm64` to `ghcr.io/<owner>/obzerver` as `X.Y.Z`, `X.Y` and `latest`.

### Fixed
- Empty env vars are treated as unset. Previously `OBZERVER_RETENTION_DAYS=""` (as produced by compose `${VAR:-}`) became 0-day retention. Invalid or non-positive retention falls back to 7.
- A code comment in the Profiler page was picked up by Tailwind as a CSS class, which caused a build warning.

## v0.3.1

**Versioning switches to 0.x, and the packages are ready to publish to npm.** No functional changes from v3.0.0.

### Changed
- All packages are now `0.3.1` (`@obzerver/node`, `@obzerver/server`, `@obzerver/dashboard`); examples and the server depend on `@obzerver/node@^0.3.1`. Note: with 0.x versions, `^0.3.1` accepts `0.3.x` only, so every 0.x minor release can carry breaking changes.

### Added
- `@obzerver/node`: its own README (setup, options, auto-captured data, requirements), a LICENSE file, `publishConfig.access: public`, and a `prepublishOnly` script that builds and tests before publishing.
- `@obzerver/server`: LICENSE, `publishConfig.access: public`, and a `prepublishOnly` that rebuilds the dashboard into `public/`, builds and tests.
- Root `LICENSE` (MIT) and a "Publishing to npm" section in the README.

### Removed
- A stray Redis `dump.rdb` that was committed in v3.0.0; `dump.rdb` and `*.tgz` are now git-ignored.

## v0.3.0

**Background jobs are automatic, and Obzerver now covers the "respond" side: email alerts, SLOs with burn-rate alerts, and public status pages.**

### Added
- **Automatic job instrumentation** (SDK). No wrappers needed:
  - **BullMQ**: every `Worker` run becomes a job named after the job (`queue.add('send-receipt', …)`), with queue, queue wait (`processedOn - timestamp`) and attempt number. Retries show as attempt 2, 3, ….
  - **node-cron**: each `cron.schedule()` / `createTask()` tick is a job, named from `options.name`, the function name, or the expression.
  - **cron** (kelektiv): each `CronJob` tick is a job, named from the job's `name` or callback.
  - ESM `import`s of these packages are routed to the patched CommonJS copy with `module.registerHooks`.
  - New `instrument` toggles: `bullmq`, `nodeCron`, `cron`.
  - The manual `bullmq()` / `job()` wrappers still work. If they run inside an automatic job, no duplicate trace is created.
- **Email alerts** (server): a new `email` channel on alert rules (`to: 'a@x.io, b@x.io'`), sent through any SMTP server (nodemailer). Configure with `OBZERVER_SMTP_URL` / `OBZERVER_MAIL_FROM` or in **Setup & settings** (password masked, test email button). Messages are HTML plus plain text, with `[FIRING]` / `[RESOLVED]` / `[TEST]` subjects.
- **SLOs** (`/slos`): availability or latency objectives on an app, route or job over 1–90 days. Each shows SLI, error budget remaining, burn-down chart, SLI vs target, and burn rates over 5m/30m/1h/6h/1d. A state of *healthy / at risk / burning / exhausted* is computed, with a warning when the window is only partly covered by retained data.
  - Each SLO gets two managed **burn-rate alert rules**: fast (14.4× over 1h and 5m) and slow (6× over 6h and 30m). Both windows must exceed the threshold before a rule fires. They use the SLO's notification channels and are removed with it.
- **Public status pages** (`/status-pages` in the dashboard, `/status/<slug>` public HTML, `/api/public/status/<slug>` JSON):
  - Components map to an app, optionally a route or job, with an optional latency limit. Status comes from the last 10 minutes of traffic using a Wilson lower bound on the failure rate.
  - 90-day uptime bars per component.
  - Incidents with impact (minor/major/critical), status updates (investigating → identified → monitoring → resolved) and affected components. An incident's impact overrides the component status while it is open.
  - **Auto incidents** (optional per page): opened when a component reaches partial or major outage, escalated, and resolved when it recovers. Checked every 60 seconds.
  - Public views never include internal service or route names, are exempt from the dashboard password, and return 404 until published.
- **MCP**: `list_slos` and `get_status_pages` tools (24 total).
- **Demo seed** creates four SLOs and an "Acme Shop Status" page with an open incident.

### Changed
- `examples/express-shop` uses a real BullMQ queue and `node-cron` with no Obzerver code, plus one `job()` for a plain interval.
- Alerts list shows SLO burn rules with an **Edit SLO** link instead of edit/delete.

## v0.2.0

**Project renamed from Tracebeam to Obzerver.** The rename covers packages (`@obzerver/node`, `@obzerver/server`), the CLI (`obzerver`), environment variables (`OBZERVER_*`, previously `TRACEBEAM_*`), the ingest header (`x-obzerver-key`), key prefixes (`obz_live_…`, `obz_mcp_…`) and the dashboard branding. Existing keys keep working because keys are stored values, not checked by prefix. Dashboard sessions are reset because the cookie name changed.

**All code is TypeScript.** The SDK, server, examples, scripts and tests are written in strict TypeScript. The dashboard already was.

### Changed
- **SDK (`@obzerver/node`)** is written in TypeScript and compiled to CommonJS in `dist/`, with generated type declarations. The hand-written `index.d.ts` is gone.
  - ESM and TypeScript apps can use named imports: `import { init, instrument, metrics } from '@obzerver/node'`.
  - The recommended setup for TypeScript apps is an `instrument.ts` file preloaded with `node --import ./instrument.ts server.ts`, or zero-code with `node --import @obzerver/node/register server.ts`.
  - The SDK ↔ collector wire format is published as types at `@obzerver/node/protocol`, and the server and demo seeder are typed against it.
- **Server (`@obzerver/server`)** is written in TypeScript (ESM, `NodeNext`) and compiled to `dist/`. The CLI entry is `dist/cli.js` (`obzerver` bin); a new `obzerver version` command prints the version.
  - A typed `Db` wrapper over `node:sqlite` replaces raw prepared-statement calls.
  - Fastify routes declare their params, querystrings and bodies.
- **Examples** are TypeScript and run directly on Node's built-in type stripping:
  - express-shop uses `instrument.ts` plus `server.ts`, with typed Express, pg and ioredis.
  - fastify-billing runs zero-code with `--import @obzerver/node/register`.
- **Scripts** (`demo.ts`, `traffic.ts`) and **tests** (`sdk.test.mts`, `server.test.ts`) are TypeScript.
- The root `tsconfig.json` type-checks everything Node runs directly, with `erasableSyntaxOnly`. `npm run typecheck` checks all four projects.
- The dashboard shows the running version in the sidebar. `/api/meta` and MCP `serverInfo` report it.
- The dashboard's setup snippets show TypeScript.
- The Node requirement is now **22.18+**, so `.ts` files run without flags.

### Fixed
- The release-verdict cache was shared across databases in one process, so two servers in the same process could return each other's verdicts. It is now per database.
- "Where time goes" on the overview showed `0s` for routes under half a second.

### Upgrading from v1
- Rename the environment variables `TRACEBEAM_*` to `OBZERVER_*`, and the package imports `@tracebeam/node` to `@obzerver/node`.
- The default database path moved from `.tracebeam/` to `.obzerver/`. To keep your data, move the folder or point `OBZERVER_DB` at the old file.
- Rebuild: `npm install && npm run build`. Packages now ship `dist/`, not `src/`.
- Server entry moved from `packages/server/bin/obzerver.js` to `packages/server/dist/cli.js`. `npm start` handles this.
- SDK usage from CommonJS (`require('@obzerver/node').init(...)`) is unchanged. The data format and the database schema are unchanged, so v1 databases open as-is.

## v0.1.0

The initial MVP: a JavaScript SDK for Express and Fastify; a collector with SQLite storage, alerts, issues and an MCP server; a React dashboard; two example services; demo seeding; and tests.
