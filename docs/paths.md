# Paths: the requests behind a route (0.32.6)

Obzerver names, alerts on and keeps SLOs for an HTTP route by its template: `GET /products/[id]`, not `/products/329`. That keeps the numbers readable, but it can hide one record that hurts the route: a product with thousands of reviews, an archived item that takes a slow path, one customer's oversized account. The route's p95 barely moves, and nothing says which one.

A route's page has a **Paths** tab for that. It's there on every HTTP route that has more than one real path.

![A route's Paths: product pages by id, one archived product taking 44% of the time](screenshots/route-paths.png)

## How requests are split

| The route | Split by | Why |
|---|---|---|
| `/products/[id]`, `/products/:id`, `/products/{id}` | the value of `id` | the record is what differs |
| `/orgs/:org/projects/:id` | `org`, and separately `id` | a slow org is spread over all its projects' paths: grouped by whole path, nothing stands out; grouped by `org`, it does |
| `/docs/[...slug]`, `/shop/[[...slug]]`, `/files/*` | the whole path | on a catch-all the path is the page itself |

Next.js (`[id]`, `[...slug]`, `[[...slug]]`), Express and Fastify (`:id`, `*`) and OpenAPI-style (`{id}`) templates are understood. Values are shown decoded. The query string is never part of a path.

## What each row shows

Calls, p95, the share that failed, the share of the time spent in the database (from the requests whose spans were kept), and on a Next.js page how often the page cache served it.

A p95 over a handful of calls says little, so a param's table lists the values seen **at least 20 times**, busiest first; the rest are one row ("390 other values · 1,625 calls, 1 to 9 each · p95 13.6ms") with **show all**. When fewer than three values reach 20 calls, the five busiest are listed instead. A whole-path table lists the 20 busiest. Clicking a row opens its traces.

## One that stands out

A value is called out when it has at least 5 calls and either:

- takes at least 20% of the route's time and at least 3× its share of the calls, or
- has at least half of the route's failures (with 3 or more failures) and at least 3× its share of the calls.

> One id stands out: `329` is 4% of the calls but 44% of the time, and all 9 failures (p95 126ms).

The same line appears at the bottom of the route's **Overview**, as a link to the tab. When nothing stands out, Overview says nothing.

## Where the data comes from

Paths are counted from the requests Obzerver keeps as they are (7 days by default, `OBZERVER_RETENTION_DAYS`). The hourly summaries kept longer are per route, so a window older than that has no Paths tab. Nothing to set up.

A path can carry personal data (`/users/jane@example.com`). It's already in each trace; Paths lists it next to its numbers. Use [redaction rules](redaction.md) to keep such values out of what Obzerver stores.
