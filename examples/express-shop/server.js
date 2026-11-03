// Example Express 5 shop instrumented with Tracebeam.
// Initialise the SDK before requiring express, pg or ioredis.
const tracebeam = require('@tracebeam/node').init({
  serviceId: process.env.TRACEBEAM_SERVICE || 'shop-api',
  serviceVersion: process.env.TRACEBEAM_VERSION || require('./package.json').version,
  tracesSampleRate: 1,
  http: {
    ignore: ['/health'],
    getUserId: (req) => req.user && req.user.id,
    capture: { body: { maxBytes: 2048 }, slowerThanMs: 800 },
  },
});

const express = require('express');
const { Pool } = require('pg');
const Redis = require('ioredis');

const db = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://postgres@localhost:5433/postgres', max: 10 });
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6380', { lazyConnect: false, maxRetriesPerRequest: 1 });
const BILLING_URL = process.env.BILLING_URL || 'http://localhost:3002';
const ordersCreated = (channel) => tracebeam.metrics.counter('orders_created', { channel });
const cartValue = tracebeam.metrics.summary('cart_value_usd');

class NotFoundError extends Error { constructor(m) { super(m); this.status = 404; } }
class PaymentDeclinedError extends Error { constructor(m) { super(m); this.status = 402; } }

// ---------------------------------------------------------------- services
class CatalogService {
  async list(category) {
    const key = `products:${category}`;
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached);
    const { rows } = await db.query('SELECT id, name, price, stock FROM products WHERE category = $1 AND active = true ORDER BY id LIMIT 50', [category]);
    await redis.set(key, JSON.stringify(rows), 'EX', 20);
    return rows;
  }
  async findById(id) {
    const { rows } = await db.query('SELECT * FROM products WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundError(`Product ${id} not found`);
    return rows[0];
  }
  async search(q) {
    // Deliberately unindexed search.
    const { rows } = await db.query("SELECT id, name FROM products WHERE name ILIKE '%' || $1 || '%' ORDER BY name LIMIT 20", [q]);
    return rows;
  }
}

class OrdersService {
  async list(userId) {
    const { rows: orders } = await db.query('SELECT id, total, status, created_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20', [userId]);
    // N+1: one query per order (the kind of thing the Queries view flags).
    for (const o of orders) {
      const { rows } = await db.query('SELECT product_id, qty, price FROM order_items WHERE order_id = $1', [o.id]);
      o.items = rows;
    }
    return orders;
  }
  async findById(id, userId) {
    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!rows[0]) throw new NotFoundError('Order not found');
    return rows[0];
  }
}

class PaymentsService {
  async charge(userId, amount) {
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 180)); // payment provider latency
    if (Math.random() < 0.05) throw new PaymentDeclinedError('Card was declined (insufficient_funds)');
    return { id: `ch_${Date.now()}`, amount };
  }
}

class CheckoutService {
  constructor(payments) { this.payments = payments; }
  async applyCoupon(total, code) {
    if (!code) return total;
    const { rows } = await db.query('SELECT code, discount FROM coupons WHERE code = $1', [code]);
    const coupon = rows[0];
    // Bug: unknown codes leave `coupon` undefined.
    return total * (1 - coupon.discount.percentOff / 100);
  }
  async placeOrder(userId, { items, coupon }) {
    const client = await db.connect();
    try {
      const ids = items.map((i) => i.productId);
      const { rows: products } = await client.query('SELECT id, price, stock FROM products WHERE id = ANY($1::int[])', [ids]);
      let total = items.reduce((n, i) => n + Number((products.find((p) => p.id === i.productId) || { price: 0 }).price) * i.qty, 0);
      total = await this.applyCoupon(total, coupon);
      await this.payments.charge(userId, total);
      await client.query('BEGIN');
      const { rows: [order] } = await client.query('INSERT INTO orders(user_id, total, status) VALUES($1, $2, $3) RETURNING id', [userId, total, 'paid']);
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
for (const C of [CatalogService, OrdersService, PaymentsService, CheckoutService]) tracebeam.instrument(C);
const catalog = new CatalogService();
const orders = new OrdersService();
const checkout = new CheckoutService(new PaymentsService());

// ---------------------------------------------------------------- http
const app = express();
app.use(express.json());

app.use(function requireUser(req, res, next) {
  const id = req.get('x-user');
  if (id) req.user = { id };
  next();
});

const auth = function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'login required' });
  next();
};

app.get('/health', (req, res) => res.json({ ok: true }));

app.get('/products', async function listProducts(req, res) {
  res.json(await catalog.list(req.query.category || 'all'));
});

app.get('/products/:id', async function getProduct(req, res) {
  res.json(await catalog.findById(Number(req.params.id)));
});

app.get('/search', async function searchProducts(req, res) {
  res.json(await catalog.search(String(req.query.q || '')));
});

app.get('/orders', auth, async function listOrders(req, res) {
  res.json(await orders.list(req.user.id));
});

app.get('/orders/:id', auth, async function getOrder(req, res) {
  res.json(await orders.findById(Number(req.params.id), req.user.id));
});

app.post('/checkout', auth, async function checkoutHandler(req, res) {
  const result = await checkout.placeOrder(req.user.id, req.body);
  ordersCreated(req.get('x-channel') || 'web').inc();
  cartValue.observe(result.total);
  console.log(`order ${result.orderId} placed by ${req.user.id} total=${result.total.toFixed(2)}`);
  res.status(201).json(result);
});

app.post('/auth/login', async function login(req, res) {
  await tracebeam.span('bcrypt.compare', () => new Promise((r) => setTimeout(r, 40 + Math.random() * 20)));
  if (req.body && req.body.password === 'wrong') return res.status(401).json({ error: 'invalid credentials' });
  res.json({ token: 'demo' });
});

app.get('/slow', async function slowReport(req, res) {
  await db.query('SELECT pg_sleep(1.2)');
  res.json({ ok: true });
});

// eslint-disable-next-line no-unused-vars
app.use(function errorHandler(err, req, res, next) {
  const status = err.status || 500;
  if (status >= 500) console.error(`unhandled error on ${req.method} ${req.originalUrl}:`, err.message);
  res.status(status).json({ error: err.message });
});

// ---------------------------------------------------------------- jobs
const sendEmail = tracebeam.job('send-email', async (orderId) => {
  await db.query('SELECT id, user_id, total FROM orders WHERE id = $1', [orderId]);
  await new Promise((r) => setTimeout(r, 30 + Math.random() * 120));
  if (Math.random() < 0.04) throw new Error('421 4.7.0 Try again later, closing connection');
}, { queue: 'emails', meta: (orderId, enqueuedAt) => ({ queueWait: Date.now() - enqueuedAt, attempt: 1 }) });

const syncInventory = tracebeam.cron('sync-inventory', async () => {
  const { rows } = await db.query('SELECT id FROM products WHERE stock < 20');
  for (const r of rows.slice(0, 5)) await db.query('UPDATE products SET stock = stock + 50 WHERE id = $1', [r.id]);
  tracebeam.metrics.gauge('low_stock_products').set(rows.length);
});

async function migrate() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS products (id SERIAL PRIMARY KEY, name TEXT, category TEXT, price NUMERIC, stock INT, active BOOLEAN DEFAULT true);
    CREATE TABLE IF NOT EXISTS orders (id SERIAL PRIMARY KEY, user_id TEXT, total NUMERIC, status TEXT, created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS order_items (id SERIAL PRIMARY KEY, order_id INT, product_id INT, qty INT, price NUMERIC);
    CREATE TABLE IF NOT EXISTS coupons (code TEXT PRIMARY KEY, discount JSONB);
  `);
  const { rows } = await db.query('SELECT COUNT(*)::int n FROM products');
  if (rows[0].n === 0) {
    const cats = ['all', 'shoes', 'shirts', 'hats'];
    for (let i = 1; i <= 120; i++) await db.query('INSERT INTO products(name, category, price, stock) VALUES($1, $2, $3, $4)', [`Product ${i}`, cats[i % 4], (5 + (i % 40)).toFixed(2), 100]);
    await db.query(`INSERT INTO coupons VALUES ('WELCOME10', '{"percentOff": 10}'::jsonb) ON CONFLICT DO NOTHING`);
  }
}

migrate().then(() => {
  const port = Number(process.env.PORT || 3001);
  app.listen(port, () => console.log(`express-shop listening on :${port}`));
  // in-process "queue" so the example needs nothing beyond Postgres + Redis
  setInterval(async () => {
    const { rows } = await db.query('SELECT id FROM orders ORDER BY id DESC LIMIT 1');
    if (rows[0]) sendEmail(rows[0].id, Date.now() - Math.random() * 400).catch(() => {});
  }, 3000).unref();
  setInterval(() => syncInventory().catch(() => {}), 30000).unref();
}).catch((e) => { console.error('migration failed', e); process.exit(1); });
