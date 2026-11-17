// Example Express 5 shop. Tracing comes from instrument.ts (loaded with --import);
// the service classes in shop.service.ts are instrumented automatically by their file name.
// This file only uses the SDK for one job() wrapper, a custom span and metrics.
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { Queue, Worker } from 'bullmq';
import cron from 'node-cron';
import { job, span, metrics } from '@obzerver/node';
import { db } from './db.ts';
import { HttpError } from './errors.ts';
import { CatalogService, OrdersService, PaymentsService, CheckoutService, type CheckoutBody } from './shop.service.ts';

interface User { id: string }
type AuthedRequest = Request & { user?: User };

const redisUrl = new URL(process.env.REDIS_URL || 'redis://localhost:6380');
const bullConnection = { host: redisUrl.hostname, port: Number(redisUrl.port || 6379) };
const emailQueue = new Queue<{ orderId: number }>('emails', { connection: bullConnection });
const cartValue = metrics.summary('cart_value_usd');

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
