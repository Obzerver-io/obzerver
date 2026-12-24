# tRPC

Obzerver names each tRPC call after its procedure (`QUERY user.byId`, `MUTATION post.create`) and shows tRPC under its own tab on **Requests**. Nothing to set up: with the Node.js SDK running, tRPC 10 and 11 are picked up on Express, Fastify, the standalone server and Next.js route handlers.

![tRPC procedures under Requests](screenshots/requests-trpc.png)

## What you get

- **Each procedure by name**, not the endpoint. In Next.js, every procedure used to be one route (`GET /api/trpc/[trpc]`); now each is its own row, with its calls, p95, failures and time in the database.
- **Batches split.** A batched request (`httpBatchLink`, or the streamed `httpBatchStreamLink`) becomes one request per procedure. Each ends when its own procedure did, so a slow `post.list` doesn't hide inside `user.byId`. Each carries its own input.
- **Errors with their code.** What a procedure throws reaches **Errors** with your own stack and source line. `INTERNAL_SERVER_ERROR` fails the request; `BAD_REQUEST`, `NOT_FOUND`, `UNAUTHORIZED`, `FORBIDDEN` and the other client codes are handled, like a 4xx.
- **Calls made on the server.** A procedure called through `createCaller` (a server component calling `api.post.list()` in create-t3-app) is a step of the request that called it, with its queries under it.
- **Its own tab.** The tRPC tab shows for apps that use tRPC, even in a window with no calls, and nowhere else.

## Next.js

`withObzerver()` in `next.config` keeps `@trpc/server` out of the server bundle, so the SDK can reach it ([Next.js guide](nextjs.md)). Without `withObzerver()`, tRPC requests stay named after the route (`GET /api/trpc/[trpc]`).

## How it works

Every tRPC adapter answers through one function (`resolveResponse`; `resolveHTTPResponse` in tRPC 10). The SDK wraps it as `@trpc/server` loads, and times each procedure of the router. An ESM import of `@trpc/server` is served the same patched copy.

## Limits

- **A batch counts as several requests.** A batch of three procedures adds three to the request totals. Work the batch shares (`createContext`) is in each procedure's request, so it's counted once per procedure in "where the time goes".
- **Error codes** show as the HTTP status they map to (`NOT_FOUND` as 404), not by name.
- **Subscriptions** over SSE are one long request, as long as the connection. Over WebSockets (the `ws` adapter) they aren't traced.
- **tRPC middlewares** (`t.middleware`) are part of the procedure's own time, not steps of their own.
- **Not covered:** the fetch adapter outside Next.js (Hono, Bun, Cloudflare Workers) and AWS Lambda.
- Tested with tRPC 10.45 and 11.37.
