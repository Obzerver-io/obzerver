# @obzerver/next

Next.js for [Obzerver](https://github.com/kfiross/obzerver): routes as Next.js names them (`GET /orders/[id]`),
server actions by name (`ACTION createOrder`), middleware as a step of each request, and errors with the line in your
source. Self-hosted Next.js (`next start`, standalone, Docker), on top of `@obzerver/node`.

```bash
npm i @obzerver/node @obzerver/next
```

```ts
// instrumentation.ts
export { register, onRequestError } from '@obzerver/next';
```

```ts
// next.config.ts
import { withObzerver } from '@obzerver/next';
export default withObzerver({ /* your config */ });
```

With `OBZERVER_KEY`, `OBZERVER_ENDPOINT` and `OBZERVER_SERVICE` in the server's environment. The full guide:
[docs/nextjs.md](https://github.com/kfiross/obzerver/blob/main/docs/nextjs.md).
