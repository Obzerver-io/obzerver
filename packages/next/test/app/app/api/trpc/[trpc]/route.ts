// 0.32.7: a tRPC router served by a Next.js route handler, as create-t3-app sets it up.
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { initTRPC, TRPCError } from '@trpc/server';

const t = initTRPC.create();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const router = t.router({
  user: t.router({
    byId: t.procedure.input((v) => v as { id: number }).query(async ({ input }) => {
      await sleep(2);
      if (input.id === 0) throw new Error('users table is locked');
      if (input.id === 404) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such user' });
      return { id: input.id };
    }),
  }),
  post: t.router({ list: t.procedure.query(async () => { await sleep(30); return [{ id: 1 }]; }) }),
});

const handler = (req: Request) => fetchRequestHandler({ endpoint: '/api/trpc', req, router, createContext: () => ({}) });
export { handler as GET, handler as POST };
