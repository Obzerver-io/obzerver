# Next.js

`@obzerver/next` (0.32.0) connects a self-hosted Next.js app (`next start`, `output: 'standalone'`, Docker) with two
one-line changes. It runs on top of `@obzerver/node`, so everything the Node SDK records is there too: database queries,
outbound `fetch`, logs, CPU and memory.

| What | Recorded as |
| --- | --- |
| Pages and route handlers | by their route, as Next.js names it: `GET /orders/[id]`, `GET /api/hello` (not the URL) |
| Server actions | by name: `ACTION createOrder` (not `POST /checkout`, the page they were called from). An action written inline in a component: `ACTION app/checkout/page.tsx (inline 1)`, numbered in the order they appear in the file |
| Middleware (`proxy.ts`, `middleware.ts`) | a step of each request it ran in, with its time |
| Errors Next.js catches (pages, route handlers, server actions) | with their route, and a stack that points at your source file and line, not at `.next/` |
| Next.js's own files | not recorded: `/_next/static`, `/_next/image`, the favicon |

![Requests from a Next.js app: pages and route handlers as Next.js names them](screenshots/nextjs-requests.png)

Server actions have their own tab on **Requests**, next to HTTP (shown only when an app has them): each action
apart, by name, with its calls, latency, time in the database and failures (an action that throws). On HTTP they
would all be `POST`s to the pages that call them.

![The Server actions tab: addToCart, checkout and an inline action, each apart](screenshots/nextjs-actions.png)

The live demo has a Next.js app (`storefront`) to try this on.

Apps hosted on Vercel use the OpenTelemetry route instead (see [Any language](../README.md#any-language-opentelemetry)).
The Edge runtime isn't covered: on it, `@obzerver/next` does nothing.

## 1. Install

```bash
npm i @obzerver/node @obzerver/next
```

Keep both on the same version.

## 2. Environment (server-only)

In `.env.local`, or your host's environment. Never prefix these with `NEXT_PUBLIC_`: the key must stay on the server.

```bash
OBZERVER_KEY=obz_live_…
OBZERVER_ENDPOINT=https://obzerver.example.com
OBZERVER_SERVICE=storefront
```

## 3. instrumentation.ts

In the project root, or in `src/` if your app lives there. Next.js loads it once, when the server starts.

```ts
export { register, onRequestError } from '@obzerver/next';
```

- `register` starts Obzerver in the Node.js runtime. On the Edge runtime it does nothing, and the package's Edge entry
  keeps the Node SDK out of the Edge bundle.
- `onRequestError` reports the errors Next.js catches in pages, route handlers and server actions.

If you already have a `register()`, call Obzerver's first inside it. It takes the same options as `init()`:

```ts
import { register as startObzerver } from '@obzerver/next';

export async function register() {
  startObzerver({ serviceId: 'storefront' });
  // ...your own setup
}
export { onRequestError } from '@obzerver/next';
```

## 4. next.config.ts

```ts
import type { NextConfig } from 'next';
import { withObzerver } from '@obzerver/next';

const nextConfig: NextConfig = {
  // your config, unchanged
};

export default withObzerver(nextConfig);
```

`withObzerver`:

- adds `@obzerver/node`, `@obzerver/next`, `@obzerver/plugin-llm` and `@trpc/server` to `serverExternalPackages`. The SDK
  traces Prisma, `pg`, `fetch`, tRPC and the rest by patching them as Node.js loads them, so they have to load as
  packages, not bundled into the server build;
- turns on server source maps (`experimental.serverSourceMaps`, unless you set it), so error stacks point at your files.

A config written as a function (`(phase) => config`) works the same way.

## 5. Who the user is (optional)

In a server action, route handler or page, once you know who is signed in:

```ts
import { setUser, setTenant } from '@obzerver/node';

const session = await auth();
if (session) {
  setUser(session.user.id);        // the Users page, "users affected" on errors
  setTenant(session.user.orgId);   // multi-tenant apps: per-customer views
}
```

## 6. Build and run

```bash
next build && next start

# output: 'standalone' (and Docker)
node .next/standalone/server.js
```

Requests appear in Requests within a few seconds, under their routes and action names.

![An error in a page, with its route and the line in the app's source](screenshots/nextjs-error.png)

## Inside a request (0.32.2)

Nothing to set up: the same two lines record what happens inside each page.

| What | Recorded as |
| --- | --- |
| Rendering a page | a `render` step, with the queries and fetches it ran inside it, so its own time is only rendering |
| Fetches through Next.js's data cache (`next: { revalidate }`, `cache: 'force-cache'`) | a **Next.js cache** lookup that hit or missed, as `GET https://api.example.com/products` (no query string); a hit makes no network call. `no-store` fetches are only the fetch |
| Pages from the page cache (ISR, static pages) | from `x-nextjs-cache`: `HIT` and `STALE` were served from the cache (no render), `MISS` rendered for the request |
| A stale page regenerated in the background | a job of its own, `revalidate /products/[id]` (queue `nextjs`), with its render, fetches and queries; a failed one leaves the stale page in place |
| `unstable_cache` and `'use cache'` functions (0.32.4) | a **Next.js cache** lookup per call, hit or miss, named after the function: `'use cache' getFeatured`; `unstable_cache getCategories`, or by its tags (`unstable_cache [categories]`) when the build has minified the name, else the route it ran in. A stale entry served while it refreshes counts as a hit; one past its expire time, as a miss |

A route's page in **Requests** gets an **Inside this Next.js route** card: middleware, render and data, each as its own
time when the page renders; how often the data cache and the page cache answered; and how many times the page was
regenerated in the background, with a link to that job. The two caches are also on **Queries**, as **Next.js cache**,
with their hit ratio.

![Inside a Next.js route: middleware, render and data, the data cache and page cache, background regenerations](screenshots/nextjs-route.png)

![One render: the data-cache lookup, the fetch and the query inside it](screenshots/nextjs-render.png)

## How it works

- **Routes.** Next.js reports its own steps through the OpenTelemetry API. `@obzerver/next` registers a small tracer of
  its own to read them (no OpenTelemetry SDK is needed), and names each request from the route Next.js resolved. If the
  app already runs its own OpenTelemetry SDK, Obzerver leaves it alone; requests are then named from the URL.
- **Server actions.** A server action is a `POST` with a `Next-Action` header holding the action's id. The build's
  `.next/server/server-reference-manifest.json` maps each id to its file and export name. It is read again when it
  changes. Set `OBZERVER_NEXT_DIST_DIR` if your `distDir` isn't `.next`.
- **Inside a request.** The render, the data cache and background regenerations come from the same spans: the render
  span (`AppRender.getBodyResult`), each `fetch` span with its `next.fetch.cache_status`, and a prerender that starts
  once the response is on its way (a regeneration, not the request's own work). The page cache comes from the
  `x-nextjs-cache` response header.
- **unstable_cache and 'use cache'.** Next.js starts no span for either, so their lookups are read where Next.js reads
  the cache: unstable_cache through the server's `IncrementalCache`, 'use cache' through the cache handlers it
  registers. A 'use cache' function's id comes from the build's server-reference manifest, its name from the source.
- **tRPC.** A route handler serving tRPC (`/api/trpc/[trpc]`) is named after each procedure it ran, and a batch is split
  into its procedures. See [tRPC](trpc.md).
- **Errors.** `onRequestError` is Next.js's hook for errors it catches. The SDK records each one on the request it
  happened in. Node.js maps stack lines through the source maps Next.js emits.

## Limits

- The Edge runtime (Edge route handlers, middleware on the Edge runtime) isn't covered.
- Apps hosted on Vercel: use `@vercel/otel` and the OpenTelemetry route.
- A `'use cache'` function is named from its source file. A build deployed without its sources (a standalone image) names it by file and place instead: `'use cache' lib/data.ts #1`.
- `unstable_cache` keeps its function's name only when the build does; give it `tags` to name it in production.
- Tested with Next.js 16 (App Router), on every release.

## Next.js 15.5

Checked once on Next.js 15.5, with webpack and Turbopack builds (the same results). Next.js 15 is out of support since October 2026, so moving to 16 is the better fix for what's missing here.

| | Next.js 15.5 |
|---|---|
| Pages and route handlers named by their route (`GET /orders/[id]`) | Yes |
| Server actions by name | Yes |
| tRPC procedures by name, batches split | Yes |
| Pages served from the page cache (ISR), and stale pages regenerated as jobs | Yes |
| Next.js's own files kept out of Requests | Yes |
| Errors with the line in your source | No: the line in the built file under `.next/server` |
| Middleware as a step of the request | No: Next.js 15 runs middleware on the Edge runtime |
| Fetches through the data cache as hits and misses | No |
| `unstable_cache` and `'use cache'` lookups | No |

Requests, queries, outgoing calls and errors are recorded either way; what says No is missing detail, not missing data.
