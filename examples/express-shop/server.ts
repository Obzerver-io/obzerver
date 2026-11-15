// Example Express 5 shop. Tracing comes from instrument.ts (loaded with --import);
// this file only uses the SDK for class instrumentation, jobs, spans and metrics.
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import pg from 'pg';
import { Redis } from 'ioredis';
import { Queue, Worker } from 'bullmq';
import cron from 'node-cron';
import { instrument, job, span, metrics } from '@obzerver/node';

interface User { id: string }
type AuthedRequest = Request & { user?: User };
interface CheckoutItem { productId: number; qty: number }
interface CheckoutBody { items: CheckoutItem[]; coupon?: string }
interface Product { id: number; name: string; price: string; stock: number }

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL || 'postgres://postgres@localhost:5433/postgres', max: 10 });
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6380', { maxRetriesPerRequest: 1 });
const BILLING_URL = process.env.BILLING_URL || 'http://localhost:3002';
const redisUrl = new URL(process.env.REDIS_URL || 'redis://localhost:6380');
const bullConnection = { host: redisUrl.hostname, port: Number(redisUrl.port || 6379) };
const emailQueue = new Queue<{ orderId: number }>('emails', { connection: bullConnection });
const cartValue = metrics.summary('cart_value_usd');

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
class NotFoundError extends HttpError { constructor(message: string) { super(404, message); } }
class PaymentDeclinedError extends HttpError { constructor(message: string) { super(402, message); } }

// ---------------------------------------------------------------- services
class CatalogService {
  async list(category: string): Promise<Product[]> {
    const key = `products:${category}`;
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached) as Product[];
    const { rows } = await db.query<Product>('SELECT id, name, price, stock FROM products WHERE category = $1 AND active = true ORDER BY id LIMIT 50', [category]);
    await redis.set(key, JSON.stringify(rows), 'EX', 20);
    return rows;
  }
  async findById(id: number): Promise<Product> {
    const { rows } = await db.query<Product>('SELECT * FROM products WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundError(`Product ${id} not found`);
    return rows[0];
  }
  async search(q: string): Promise<Pick<Product, 'id' | 'name'>[]> {
    // Deliberately unindexed search.
    const { rows } = await db.query("SELECT id, name FROM products WHERE name ILIKE '%' || $1 || '%' ORDER BY name LIMIT 20", [q]);
    return rows;
  }
}

class OrdersService {
  async list(userId: string) {
    const { rows: orders } = await db.query<{ id: number; total: string; status: string; items?: unknown[] }>(
      'SELECT id, total, status, created_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20', [userId]);
    // N+1: one query per order (the kind of thing the Queries view flags).
    for (const o of orders) {
      const { rows } = await db.query('SELECT product_id, qty, price FROM order_items WHERE order_id = $1', [o.id]);
      o.items = rows;
    }
    return orders;
  }
  async findById(id: number, userId: string) {
    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!rows[0]) throw new NotFoundError('Order not found');
    return rows[0];
  }
}

class PaymentsService {
  async charge(_userId: string, amount: number): Promise<{ id: string; amount: number }> {
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 180)); // payment provider latency
    if (Math.random() < 0.05) throw new PaymentDeclinedError('Card was declined (insufficient_funds)');
    return { id: `ch_${Date.now()}`, amount };
  }
}

class CheckoutService {
  private readonly payments: PaymentsService;
  constructor(payments: PaymentsService) { this.payments = payments; }

  async applyCoupon(total: number, code?: string): Promise<number> {
    if (!code) return total;
    const { rows } = await db.query<{ code: string; discount: { percentOff: number } }>('SELECT code, discount FROM coupons WHERE code = $1', [code]);
    const coupon = rows[0];
    // Bug: unknown codes leave `coupon` undefined. The `!` hides it from the compiler, as real bugs do.
    return total * (1 - coupon!.discount.percentOff / 100);
  }

  async placeOrder(userId: string, { items, coupon }: CheckoutBody): Promise<{ orderId: number; total: number }> {
    const client = await db.connect();
    try {
      const ids = items.map((i) => i.productId);
      const { rows: products } = await client.query<Product>('SELECT id, price, stock FROM products WHERE id = ANY($1::int[])', [ids]);
      let total = items.reduce((n, i) => n + Number(products.find((p) => p.id === i.productId)?.price ?? 0) * i.qty, 0);
      total = await this.applyCoupon(total, coupon);
      await this.payments.charge(userId, total);
      await client.query('BEGIN');
      const { rows: [order] } = await client.query<{ id: number }>('INSERT INTO orders(user_id, total, status) VALUES($1, $2, $3) RETURNING id', [userId, total, 'paid']);
      for (const i of items) {
        await client.query('INSERT INTO order_items(order_id, product_id, qty, price) VALUES($1, $2, $3, $4)', [order.id, i.productId, i.qty, 10]);
        await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [i.qty, i.productId]);
      }
      await client.query('COMMIT');
      // Distributed call: traceparent is injected automatically.
      const res = await fetch(`${BILLING_URL}/invoices`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': userId }, body: JSON.stringify({ orderId: order.id, amount: total }) });
      if (!res.ok) console.warn(`billing returned ${res.status} for order ${order.id}`);
      return { orderId: order.id, total };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
}

// Every method becomes a span: CatalogService.list, OrdersService.list, …
for (const C of [CatalogService, OrdersService, PaymentsService, CheckoutService]) instrument(C);
const catalog = new CatalogService();
const orders = new OrdersService();
const checkout = new CheckoutService(new PaymentsService());

// ---------------------------------------------------------------- http
const app = express();
app.use(express.json());

app.use(function requireUser(req: AuthedRequest, _res: Response, next: NextFunction) {
  const id = req.get('x-user');
  if (id) req.user = { id };
  next();
});

const auth: RequestHandler = function requireAuth(req: AuthedRequest, res, next) {
  if (!req.user) { res.status(401).json({ error: 'login required' }); return; }
  next();
};
const userOf = (req: Request): string => (req as AuthedRequest).user!.id;

app.get('/health', (_req, res) => { res.json({ ok: true }); });

app.get('/products', async function listProducts(req, res) {
  res.json(await catalog.list(String(req.query.category || 'all')));
});

app.get('/products/:id', async function getProduct(req, res) {
  res.json(await catalog.findById(Number(req.params.id)));
});

app.get('/search', async function searchProducts(req, res) {
  res.json(await catalog.search(String(req.query.q || '')));
});

app.get('/orders', auth, async function listOrders(req, res) {
  res.json(await orders.list(userOf(req)));
});

app.get('/orders/:id', auth, async function getOrder(req, res) {
  res.json(await orders.findById(Number(req.params.id), userOf(req)));
});

app.post('/checkout', auth, async function checkoutHandler(req: Request<Record<string, string>, unknown, CheckoutBody>, res) {
  const result = await checkout.placeOrder(userOf(req), req.body);
  metrics.counter('orders_created', { channel: req.get('x-channel') || 'web' }).inc();
  await emailQueue.add('send-receipt', { orderId: result.orderId }, { attempts: 3, backoff: { type: 'fixed', delay: 500 } });
  cartValue.observe(result.total);
  console.log(`order ${result.orderId} placed by ${userOf(req)} total=${result.total.toFixed(2)}`);
  res.status(201).json(result);
});

app.post('/auth/login', async function login(req: Request<Record<string, string>, unknown, { password?: string }>, res) {
  await span('bcrypt.compare', () => new Promise((r) => setTimeout(r, 40 + Math.random() * 20)));
  if (req.body?.password === 'wrong') { res.status(401).json({ error: 'invalid credentials' }); return; }
  res.json({ token: 'demo' });
});

app.get('/slow', async function slowReport(_req, res) {
  await db.query('SELECT pg_sleep(1.2)');
  res.json({ ok: true });
});

app.use(function errorHandler(err: Error & { status?: number }, req: Request, res: Response, _next: NextFunction) {
  const status = err.status || 500;
  if (status >= 500) console.error(`unhandled error on ${req.method} ${req.originalUrl}:`, err.message);
  res.status(status).json({ error: err.message });
});

// ---------------------------------------------------------------- jobs
// BullMQ and node-cron are instrumented automatically: no wrappers below.
new Worker<{ orderId: number }>('emails', async function sendReceipt(j) {
  await db.query('SELECT id, user_id, total FROM orders WHERE id = $1', [j.data.orderId]);
  await new Promise((r) => setTimeout(r, 30 + Math.random() * 120));
  if (Math.random() < 0.08) throw new Error('421 4.7.0 Try again later, closing connection');
}, { connection: bullConnection, concurrency: 4 });

cron.schedule('*/30 * * * * *', async function syncInventory() {
  const { rows } = await db.query<{ id: number }>('SELECT id FROM products WHERE stock < 20');
  for (const r of rows.slice(0, 5)) await db.query('UPDATE products SET stock = stock + 50 WHERE id = $1', [r.id]);
  metrics.gauge('low_stock_products').set(rows.length);
}, { name: 'sync-inventory' });

// Any other background function: wrap it with job() once.
const warmCache = job('warm-product-cache', async () => {
  for (const category of ['all', 'shoes', 'shirts', 'hats']) await catalog.list(category);
}, { queue: 'interval' });

async function migrate(): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS products (id SERIAL PRIMARY KEY, name TEXT, category TEXT, price NUMERIC, stock INT, active BOOLEAN DEFAULT true);
    CREATE TABLE IF NOT EXISTS orders (id SERIAL PRIMARY KEY, user_id TEXT, total NUMERIC, status TEXT, created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS order_items (id SERIAL PRIMARY KEY, order_id INT, product_id INT, qty INT, price NUMERIC);
    CREATE TABLE IF NOT EXISTS coupons (code TEXT PRIMARY KEY, discount JSONB);
  `);
  const { rows } = await db.query<{ n: number }>('SELECT COUNT(*)::int n FROM products');
  if (rows[0].n === 0) {
    const cats = ['all', 'shoes', 'shirts', 'hats'];
    for (let i = 1; i <= 120; i++) await db.query('INSERT INTO products(name, category, price, stock) VALUES($1, $2, $3, $4)', [`Product ${i}`, cats[i % 4], (5 + (i % 40)).toFixed(2), 100]);
    await db.query(`INSERT INTO coupons VALUES ('WELCOME10', '{"percentOff": 10}'::jsonb) ON CONFLICT DO NOTHING`);
  }
}

await migrate();
const port = Number(process.env.PORT || 3001);
app.listen(port, () => console.log(`express-shop listening on :${port}`));
setInterval(() => { warmCache().catch(() => {}); }, 15000).unref();
