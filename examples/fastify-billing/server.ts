// Example Fastify 5 billing service. No tracing code at all:
// run with `node --import @tracebeam/node/register server.ts` (see package.json).
// The only optional touch is forwarding Fastify's pino logs.
import Fastify from 'fastify';
import pg from 'pg';
import { span, pino } from '@tracebeam/node';

declare module 'fastify' {
  interface FastifyRequest { user?: { id: string } }
}

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL || 'postgres://postgres@localhost:5433/postgres', max: 5 });
const app = Fastify({ logger: { level: 'info', ...pino() } });

class UpstreamError extends Error {
  statusCode = 502;
}

app.addHook('onRequest', async (req) => {
  const user = req.headers['x-user'];
  if (typeof user === 'string') req.user = { id: user };
});

app.get('/health', async () => ({ ok: true }));

app.post<{ Body: { orderId: number; amount: number } }>('/invoices', async function createInvoice(req, reply) {
  const { orderId, amount } = req.body;
  const tax = await span('TaxProvider.calculate', async () => {
    await new Promise((r) => setTimeout(r, 20 + Math.random() * 60));
    if (Math.random() < 0.03) throw new UpstreamError('Tax provider unavailable (HTTP 503)');
    return Number(amount) * 0.17;
  });
  const { rows } = await db.query<{ id: number }>('INSERT INTO invoices(order_id, amount, tax) VALUES($1, $2, $3) RETURNING id', [orderId, amount, tax]);
  req.log.info({ orderId, invoiceId: rows[0].id }, 'invoice created');
  reply.code(201);
  return { id: rows[0].id, tax };
});

app.get<{ Querystring: { limit?: string } }>('/invoices', async function listInvoices(req) {
  const { rows } = await db.query('SELECT id, order_id, amount, tax, created_at FROM invoices ORDER BY id DESC LIMIT $1', [Number(req.query.limit) || 20]);
  return rows;
});

app.get<{ Params: { id: string } }>('/invoices/:id', async function getInvoice(req, reply) {
  const { rows } = await db.query('SELECT * FROM invoices WHERE id = $1', [req.params.id]);
  if (!rows[0]) return reply.code(404).send({ error: 'not found' });
  return rows[0];
});

await db.query('CREATE TABLE IF NOT EXISTS invoices (id SERIAL PRIMARY KEY, order_id INT, amount NUMERIC, tax NUMERIC, created_at TIMESTAMPTZ DEFAULT now())');
await app.listen({ port: Number(process.env.PORT || 3002), host: '0.0.0.0' });
