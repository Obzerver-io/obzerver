// Generates a realistic history (default 24h) for a small e-commerce system so
// every dashboard view has something to show. Payloads use the exact SDK wire
// format and go through the same ingest path as live telemetry.
import crypto from 'node:crypto';

const hex = (n) => crypto.randomBytes(n).toString('hex');
let seed = 42;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const logn = (median, spread = 0.5) => median * Math.exp(spread * Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd()));
const chance = (p) => rnd() < p;

const DOMAINS = ['acme.io', 'globex.com', 'initech.dev', 'umbrella.co', 'hooli.xyz', 'stark.industries', 'wayne.enterprises'];
const USERS = Array.from({ length: 160 }, (_, i) => `user${i + 1}@${DOMAINS[i % DOMAINS.length]}`);

class TraceBuilder {
  constructor(name, start) { this.name = name; this.t0 = start; this.spans = []; this.cursor = 0; this.root = { id: hex(8), parentId: null, name, kind: 'request', start: 0 }; this.spans.push(this.root); }
  add(parent, name, kind, dur, attrs, opts = {}) {
    const s = { id: hex(8), parentId: parent.id, name, kind, start: +(opts.at ?? this.cursor).toFixed(3), duration: +dur.toFixed(3), attrs, error: opts.error };
    if (opts.count) s.count = opts.count;
    this.spans.push(s);
    if (opts.advance !== false) this.cursor = s.start + s.duration;
    return s;
  }
  finish(total) {
    this.root.duration = +Math.max(total, this.cursor).toFixed(3);
    const kids = new Map();
    for (const s of this.spans) if (s.parentId) { if (!kids.has(s.parentId)) kids.set(s.parentId, []); kids.get(s.parentId).push(s); }
    for (const s of this.spans) {
      const k = (kids.get(s.id) || []).map((c) => [c.start, c.start + c.duration]).sort((a, b) => a[0] - b[0]);
      let cov = 0; let cs = -1; let ce = -1;
      for (const [a, b] of k) { if (a > ce) { if (ce > cs) cov += ce - cs; cs = a; ce = b; } else ce = Math.max(ce, b); }
      if (ce > cs) cov += ce - cs;
      s.self = +Math.max(0, s.duration - cov).toFixed(3);
    }
    return this.root.duration;
  }
}

const SQL = {
  orders: 'SELECT o.id, o.total, o.status, o.created_at FROM orders o WHERE o.user_id = ? ORDER BY o.created_at DESC LIMIT ?',
  orderItems: 'SELECT * FROM order_items WHERE order_id = ?',
  order: 'SELECT * FROM orders WHERE id = ?',
  products: 'SELECT id, name, price, stock FROM products WHERE category = ? AND active = ? LIMIT ?',
  product: 'SELECT * FROM products WHERE id = ?',
  cart: 'SELECT * FROM cart_items WHERE user_id = ?',
  insertOrder: 'INSERT INTO orders(user_id, total, status) VALUES(?, ?, ?) RETURNING id',
  insertItems: 'INSERT INTO order_items(order_id, product_id, qty, price) VALUES(?, ?, ?, ?)',
  stock: 'UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?',
  user: 'SELECT id, email, plan FROM users WHERE id = ?',
  coupon: 'SELECT * FROM coupons WHERE code = ? AND expires_at > NOW()',
  invoice: 'INSERT INTO invoices(order_id, amount, currency) VALUES(?, ?, ?) RETURNING id',
  invoices: 'SELECT * FROM invoices WHERE customer_id = ? ORDER BY created_at DESC',
  search: "SELECT id, name FROM products WHERE to_tsvector(name) @@ plainto_tsquery(?) LIMIT ?",
};

function frames(file, fn, line, src) {
  return [
    { fn, file: `/app/src/${file}`, rel: `src/${file}`, line, col: 17, inApp: true, context: { start: line - 3, lines: src } },
    { fn: 'OrdersController.handle', file: '/app/src/routes/orders.js', rel: 'src/routes/orders.js', line: 41, col: 22, inApp: true },
    { fn: 'Layer.handle [as handle_request]', file: '/app/node_modules/express/lib/router/layer.js', rel: 'node_modules/express/lib/router/layer.js', line: 95, col: 5, inApp: false },
  ];
}

const ERR = {
  coupon: {
    class: 'TypeError', message: "Cannot read properties of undefined (reading 'percentOff')", fingerprint: 'a1c0ffee00000001', status: 500,
    frames: frames('services/checkout.service.js', 'CheckoutService.applyCoupon', 58, [
      '  async applyCoupon(cart, code) {', '    const coupon = await this.coupons.findByCode(code);', '    // v1.5.0: coupons moved to a nested "discount" object',
      '    const pct = coupon.discount.percentOff;', '    return cart.total * (1 - pct / 100);', '  }', '']),
  },
  declined: { class: 'PaymentDeclinedError', message: 'Card was declined (insufficient_funds)', fingerprint: 'b2c0ffee00000002', status: 402, frames: frames('services/payments.service.js', 'PaymentsService.charge', 33, ['  const res = await stripe.charges.create(payload);', '  if (res.status === "failed") {', '    throw new PaymentDeclinedError(res.failure_code);', '  }', '']) },
  notFound: { class: 'NotFoundError', message: 'Order not found', fingerprint: 'c3c0ffee00000003', status: 404, frames: frames('routes/orders.js', 'getOrder', 27, ['  const order = await orders.findById(req.params.id);', '  if (!order) {', '    throw new NotFoundError("Order not found");', '  }', '']) },
  timeout: { class: 'Error', message: 'connect ETIMEDOUT 10.0.3.14:5432', fingerprint: 'd4c0ffee00000004', status: 503, frames: frames('db/pool.js', 'Pool.connect', 12, ['  const client = await pool.connect();', '  // pool exhausted during traffic spikes', '  return client;', '']) },
  pdf: { class: 'RangeError', message: 'Invalid array length while rendering invoice PDF', fingerprint: 'e5c0ffee00000005', status: null, frames: frames('jobs/invoice.job.js', 'renderInvoicePdf', 71, ['  const rows = new Array(items.length * pageFactor);', '  for (const item of items) {', '    rows.push(renderRow(item));', '  }', '']) },
  smtp: { class: 'SMTPError', message: '421 4.7.0 Try again later, closing connection', fingerprint: 'f6c0ffee00000006', status: null, frames: frames('jobs/email.job.js', 'sendEmail', 19, ['  await transport.sendMail({ to, subject, html });', '']) },
};

function errorEvent(e, trace, op, userId, version, handled) {
  return {
    ts: trace.ts, class: e.class, message: e.message, stack: `${e.class}: ${e.message}\n${e.frames.map((f) => `    at ${f.fn} (${f.file}:${f.line}:${f.col})`).join('\n')}`,
    frames: e.frames, fingerprint: e.fingerprint, status: e.status, handled, httpStatus: e.status, traceId: trace.traceId, operation: op, kind: trace.kind, userId, version,
  };
}

/** Diurnal traffic curve: busier during the day, quiet at night. */
const traffic = (ts) => { const h = new Date(ts).getUTCHours() + new Date(ts).getUTCMinutes() / 60; return 0.35 + 0.65 * Math.max(0, Math.sin(((h - 5) / 24) * 2 * Math.PI)) ** 1.2; };

export async function generate(ingest, { hours = 24, rpm = 40, now = Date.now(), onProgress } = {}) {
  const start = now - hours * 3600e3;
  const release = now - Math.min(6, hours / 3) * 3600e3; // shop-api 1.5.0 ships here
  const batches = new Map();
  const b = (service, version, instance) => {
    const k = `${service}|${version}|${instance}`;
    if (!batches.has(k)) batches.set(k, { sdk: { name: '@tracebeam/node', version: '0.1.0' }, service: { id: service, version, instance, environment: 'production', node: 'v22.11.0', frameworks: service === 'billing' ? ['fastify@5', 'pg'] : service === 'shop-worker' ? ['ioredis', 'pg'] : ['express@5', 'pg', 'ioredis'] }, traces: [], errors: [], logs: [], runtime: [], metrics: [] });
    return batches.get(k);
  };
  const flush = () => { for (const p of batches.values()) ingest(p); batches.clear(); };
  const log = (batch, ts, level, message, traceId, spanId, logger = 'console') => batch.logs.push({ ts: Math.round(ts), level, message, traceId, spanId, logger });

  const shopInstances = ['shop-api-7d9f:1', 'shop-api-7d9f:2'];
  let count = 0;

  function billingCall(parentSpan, ts, traceId, op, userId, fail) {
    const t = new TraceBuilder(op, ts);
    const auth = t.add(t.root, 'verifyApiKey', 'middleware', logn(0.6, 0.3));
    const h = t.add(t.root, op === 'POST /invoices' ? 'createInvoice' : 'listInvoices', 'handler', 0, undefined, { advance: false });
    t.cursor = auth.start + auth.duration;
    const fn = t.add(h, op === 'POST /invoices' ? 'InvoiceService.create' : 'InvoiceService.list', 'function', 0, undefined, { advance: false });
    t.cursor = fn.start + 0.2;
    t.add(fn, 'SELECT invoices', 'db', logn(3, 0.4), { system: 'postgres', statement: SQL.invoices }, {});
    if (op === 'POST /invoices') {
      t.add(fn, 'INSERT invoices', 'db', logn(4, 0.4), { system: 'postgres', statement: SQL.invoice });
      t.add(fn, 'POST api.taxjar.com', 'http', logn(60, 0.5), { host: 'api.taxjar.com', url: 'https://api.taxjar.com/v2/taxes', method: 'POST', status: fail ? 503 : 200 }, { error: fail ? 'HTTP 503' : undefined });
    }
    fn.duration = t.cursor - fn.start + 0.3; h.duration = fn.duration + 0.4;
    const total = t.finish(h.start + h.duration + 0.5);
    const batch = b('billing', '2.1.0', 'billing-5c2a:1');
    const tr = { traceId, spanId: t.root.id, parentSpanId: parentSpan.id, kind: 'http', name: op, method: op.split(' ')[0], route: op.split(' ')[1], path: op.split(' ')[1], status: fail ? 502 : 200, ts: Math.round(ts), duration: total, userId, failed: fail, sampled: true, spans: t.spans };
    if (fail) { tr.errorClass = 'UpstreamError'; tr.fingerprint = '07c0ffee00000007'; tr.errorMessage = 'Tax provider unavailable (HTTP 503)'; batch.errors.push({ ts: Math.round(ts), class: 'UpstreamError', message: 'Tax provider unavailable (HTTP 503)', frames: frames('services/invoice.service.js', 'InvoiceService.create', 44, ['  const tax = await taxjar.calculate(order);', '  if (!tax.ok) throw new UpstreamError(`Tax provider unavailable (HTTP ${tax.status})`);', '']), fingerprint: '07c0ffee00000007', handled: false, httpStatus: 502, traceId, operation: op, kind: 'http', userId }); log(batch, ts + total, 'error', `Tax provider failed for order: HTTP 503`, traceId, fn.id, 'InvoiceService'); }
    batch.traces.push(tr);
    return total;
  }

  function shopRequest(ts) {
    const version = ts >= release ? '1.5.0' : '1.4.0';
    const instance = pick(shopInstances);
    const batch = b('shop-api', version, instance);
    const userId = chance(0.85) ? pick(USERS) : null;
    const r = rnd();
    const routes = [
      [0.26, 'GET /products'], [0.16, 'GET /products/:id'], [0.14, 'GET /orders'], [0.08, 'GET /orders/:id'], [0.1, 'GET /cart'],
      [0.06, 'POST /cart/items'], [0.07, 'POST /checkout'], [0.05, 'GET /search'], [0.04, 'GET /users/me'], [0.02, 'POST /auth/login'], [0.02, 'GET /health'],
    ];
    let acc = 0; let op = routes[0][1];
    for (const [p, name] of routes) { acc += p; if (r < acc) { op = name; break; } }
    const traceId = hex(16);
    const t = new TraceBuilder(op, ts);
    const [method, route] = op.split(' ');
    let status = 200;
    let err = null;
    let handled = false;
    t.add(t.root, 'jsonParser', 'middleware', logn(0.15, 0.3));
    t.add(t.root, 'corsMiddleware', 'middleware', logn(0.05, 0.3));
    if (op !== 'GET /health' && op !== 'POST /auth/login' && op !== 'GET /products' && op !== 'GET /search') {
      const auth = t.add(t.root, 'requireAuth', 'middleware', 0, undefined, { advance: false });
      t.cursor = auth.start + 0.1;
      t.add(auth, 'GET', 'db', logn(0.5, 0.3), { system: 'redis', statement: 'GET' });
      auth.duration = t.cursor - auth.start + 0.2; t.cursor = auth.start + auth.duration;
    }
    const handlerName = {
      'GET /products': 'listProducts', 'GET /products/:id': 'getProduct', 'GET /orders': 'listOrders', 'GET /orders/:id': 'getOrder', 'GET /cart': 'getCart',
      'POST /cart/items': 'addCartItem', 'POST /checkout': 'checkout', 'GET /search': 'searchProducts', 'GET /users/me': 'getMe', 'POST /auth/login': 'login', 'GET /health': 'health',
    }[op];
    const h = t.add(t.root, handlerName, 'handler', 0, undefined, { advance: false });
    t.cursor = h.start + 0.2;
    const svc = (name) => { const s = t.add(h, name, 'function', 0, undefined, { advance: false }); t.cursor = s.start + 0.1; return s; };
    const close = (s, extra = 0.2) => { s.duration = +(t.cursor - s.start + extra).toFixed(3); t.cursor = s.start + s.duration; };
    const q = (parent, key, med = 2, attrs = {}) => t.add(parent, `${SQL[key].split(' ')[0]} ${(SQL[key].match(/\b(?:FROM|INTO|UPDATE)\s+(\w+)/i) || [])[1]}`, 'db', logn(med, 0.45), { system: 'postgres', statement: SQL[key], ...attrs });
    const busy = traffic(ts) > 0.85;

    switch (op) {
      case 'GET /products': { const s = svc('CatalogService.list'); t.add(s, 'GET', 'db', logn(0.4, 0.3), { system: 'redis', statement: 'GET' }); if (chance(0.3)) q(s, 'products', 6); close(s); break; }
      case 'GET /products/:id': { const s = svc('CatalogService.findById'); q(s, 'product', 1.5); if (chance(0.03)) { status = 404; err = ERR.notFound; handled = true; } close(s); break; }
      case 'GET /orders': {
        const s = svc('OrdersService.list'); q(s, 'orders', 4);
        // v1.5.0 introduced an N+1: items loaded per order
        const n = version === '1.5.0' ? 18 + Math.floor(rnd() * 25) : 1;
        if (n > 1) { const per = logn(1.1, 0.3); t.add(s, 'SELECT order_items', 'db', per * n, { system: 'postgres', statement: SQL.orderItems, collapsed: n }, { count: n }); } else q(s, 'orderItems', 3);
        close(s); break;
      }
      case 'GET /orders/:id': { const s = svc('OrdersService.findById'); q(s, 'order', 1.6); q(s, 'orderItems', 2); if (chance(0.06)) { status = 404; err = ERR.notFound; handled = true; } close(s); break; }
      case 'GET /cart': { const s = svc('CartService.get'); q(s, 'cart', 2); close(s); break; }
      case 'POST /cart/items': { const s = svc('CartService.addItem'); q(s, 'product', 1.5); q(s, 'cart', 2); close(s); status = 201; break; }
      case 'GET /search': { const s = svc('SearchService.query'); q(s, 'search', busy ? 70 : 28, {}); close(s); break; }
      case 'GET /users/me': { const s = svc('UsersService.me'); q(s, 'user', 1.2); close(s); break; }
      case 'POST /auth/login': { const s = svc('AuthService.login'); q(s, 'user', 1.4); t.add(s, 'bcrypt.compare', 'function', logn(55, 0.15)); if (chance(0.08)) status = 401; close(s); break; }
      case 'GET /health': break;
      case 'POST /checkout': {
        const s = svc('CheckoutService.placeOrder');
        q(s, 'cart', 2);
        const c = t.add(s, 'CheckoutService.applyCoupon', 'function', 0, undefined, { advance: false }); t.cursor = c.start + 0.1;
        q(c, 'coupon', 1.5);
        const couponBug = version === '1.5.0' && chance(0.11);
        c.duration = t.cursor - c.start + 0.1; t.cursor = c.start + c.duration;
        if (couponBug) { c.error = ERR.coupon.message; status = 500; err = ERR.coupon; close(s); break; }
        if (busy && chance(0.04)) { status = 503; err = ERR.timeout; t.add(s, 'Pool.connect', 'function', logn(2000, 0.1), undefined, { error: ERR.timeout.message }); close(s); break; }
        const pay = t.add(s, 'PaymentsService.charge', 'function', 0, undefined, { advance: false }); t.cursor = pay.start + 0.2;
        t.add(pay, 'POST api.stripe.com', 'http', logn(240, 0.35), { host: 'api.stripe.com', url: 'https://api.stripe.com/v1/charges', method: 'POST', status: 200 });
        pay.duration = t.cursor - pay.start + 0.3; t.cursor = pay.start + pay.duration;
        if (chance(0.05)) { status = 402; err = ERR.declined; handled = true; pay.error = ERR.declined.message; close(s); break; }
        q(s, 'insertOrder', 3); q(s, 'insertItems', 2.5); q(s, 'stock', 2.2);
        const bc = t.add(s, 'POST billing.internal', 'http', 0, { host: 'billing.internal', url: 'http://billing.internal/invoices', method: 'POST', status: 200 }, { advance: false });
        const billFail = chance(0.015);
        const bd = billingCall(bc, ts + bc.start + 0.8, traceId, 'POST /invoices', userId, billFail);
        bc.duration = bd + 1.6; if (billFail) { bc.attrs.status = 502; bc.error = 'HTTP 502'; } t.cursor = bc.start + bc.duration;
        close(s); status = 201;
        log(batch, ts + t.cursor, 'info', `Order placed for ${userId || 'guest'}`, traceId, s.id, 'CheckoutService');
        break;
      }
      default: break;
    }
    close(h, 0.3);
    const total = t.finish(t.cursor + 0.3);
    const failed = status >= 500;
    const tr = {
      traceId, spanId: t.root.id, parentSpanId: null, kind: 'http', name: op, method, route, path: route.replace(':id', String(1000 + Math.floor(rnd() * 9000))),
      status, ts: Math.round(ts), duration: total, userId, failed, sampled: true, spans: t.spans,
    };
    if (err) {
      tr.errorClass = err.class; tr.fingerprint = err.fingerprint; tr.errorMessage = err.message;
      batch.errors.push(errorEvent(err, { ...tr, kind: 'http' }, op, userId, version, handled));
      if (failed) {
        tr.capture = { reason: 'failed', headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)', 'content-type': 'application/json', 'x-request-id': hex(6) }, body: '{"couponCode":"BLACKFRIDAY","paymentMethod":"pm_[REDACTED]"}' };
        log(batch, ts + total, 'error', `${err.class}: ${err.message}`, traceId, h.id, 'ExceptionHandler');
      } else log(batch, ts + total, 'warn', `${err.class}: ${err.message} (${status})`, traceId, h.id, 'ExceptionHandler');
    } else if (total > 1500) {
      tr.capture = { reason: 'slow', headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } };
      log(batch, ts + total, 'warn', `Slow request ${op} took ${total.toFixed(0)}ms`, traceId, h.id, 'http');
    }
    if (chance(0.15) && op !== 'GET /health') log(batch, ts + 1, 'debug', `${method} ${tr.path} user=${userId || 'anonymous'}`, traceId, t.root.id, 'http');
    batch.traces.push(tr);
    count++;
  }

  function job(ts, name, queue) {
    const batch = b('shop-worker', '1.2.3', 'worker-1');
    const traceId = hex(16);
    const t = new TraceBuilder(name, ts);
    t.root.kind = 'job';
    let failed = false;
    let err = null;
    const s = t.add(t.root, { 'send-email': 'EmailJob.process', 'generate-invoice': 'InvoiceJob.process', 'sync-inventory': 'InventorySync.run', 'cleanup-carts': 'CartCleanup.run' }[name], 'function', 0, undefined, { advance: false });
    t.cursor = s.start + 0.2;
    if (name === 'send-email') { t.add(s, 'POST api.sendgrid.com', 'http', logn(180, 0.4), { host: 'api.sendgrid.com', url: 'https://api.sendgrid.com/v3/mail/send', method: 'POST', status: 202 }); if (chance(0.03)) { failed = true; err = ERR.smtp; } }
    if (name === 'generate-invoice') { t.add(s, 'SELECT orders', 'db', logn(3, 0.4), { system: 'postgres', statement: SQL.order }); t.add(s, 'renderInvoicePdf', 'function', logn(420, 0.35)); if (chance(0.02)) { failed = true; err = ERR.pdf; } }
    if (name === 'sync-inventory') { for (let i = 0; i < 3; i++) t.add(s, 'GET erp.partner.net', 'http', logn(300, 0.3), { host: 'erp.partner.net', url: 'https://erp.partner.net/api/stock', method: 'GET', status: 200 }); t.add(s, 'UPDATE products', 'db', logn(40, 0.3), { system: 'postgres', statement: SQL.stock }, { count: 120 }); }
    if (name === 'cleanup-carts') t.add(s, 'DELETE cart_items', 'db', logn(80, 0.3), { system: 'postgres', statement: 'DELETE FROM cart_items WHERE updated_at < NOW() - INTERVAL ?' });
    s.duration = t.cursor - s.start + 0.3;
    if (err) s.error = err.message;
    const total = t.finish(s.duration + 0.5);
    const tr = { traceId, spanId: t.root.id, kind: 'job', name, route: name, status: failed ? 500 : 200, ts: Math.round(ts), duration: total, failed, queue, queueWait: queue === 'cron' ? logn(5, 0.3) : logn(traffic(ts) > 0.8 ? 1800 : 120, 0.7), attempt: failed ? 1 : chance(0.05) ? 2 : 1, sampled: true, spans: t.spans };
    if (err) { tr.errorClass = err.class; tr.fingerprint = err.fingerprint; tr.errorMessage = err.message; batch.errors.push(errorEvent(err, tr, name, null, '1.2.3', false)); log(batch, ts + total, 'error', `Job ${name} failed: ${err.message}`, traceId, s.id, 'worker'); }
    else if (chance(0.3)) log(batch, ts + total, 'info', `Job ${name} completed in ${total.toFixed(0)}ms`, traceId, s.id, 'worker');
    batch.traces.push(tr);
  }

  // Walk time forward minute by minute.
  for (let m = start; m < now; m += 60000) {
    const n = Math.max(0, Math.round(rpm * traffic(m) * (0.8 + rnd() * 0.4)));
    for (let i = 0; i < n; i++) shopRequest(m + rnd() * 60000);
    // billing gets direct traffic too
    for (let i = 0; i < Math.round(n * 0.15); i++) {
      const ts = m + rnd() * 60000;
      billingCall({ id: null }, ts, hex(16), 'GET /invoices', chance(0.8) ? pick(USERS) : null, false);
    }
    // jobs
    for (let i = 0; i < Math.round(n * 0.12); i++) job(m + rnd() * 60000, 'send-email', 'emails');
    for (let i = 0; i < Math.round(n * 0.05); i++) job(m + rnd() * 60000, 'generate-invoice', 'invoices');
    if (new Date(m).getUTCMinutes() % 15 === 0) job(m + 100, 'sync-inventory', 'cron');
    if (new Date(m).getUTCMinutes() === 0) job(m + 200, 'cleanup-carts', 'cron');
    // runtime samples every 15s
    for (let s = 0; s < 60000; s += 15000) {
      const ts = m + s;
      const load = traffic(ts);
      const hoursIn = (ts - start) / 3600e3;
      for (const inst of shopInstances) {
        const ver = ts >= release ? '1.5.0' : '1.4.0';
        const leak = ts >= release ? (ts - release) / 3600e3 * 9 : 0; // slow leak after the release
        const spike = (ts % (3 * 3600e3)) < 120000 ? 45 : 0;
        b('shop-api', ver, inst).runtime.push({ ts, cpu: 8 + load * 38 + rnd() * 6 + spike / 2, rss: (150 + load * 30 + leak + rnd() * 5) * 1048576, heapUsed: (70 + load * 25 + leak * 0.8 + rnd() * 6) * 1048576, heapTotal: (110 + load * 30 + leak) * 1048576, external: 12e6, elDelayP50: 10.2 + rnd() * 0.4, elDelayP99: 11 + load * 7 + rnd() * 3 + spike, elDelayMax: 14 + load * 20 + spike * 2, elu: 6 + load * 30 + rnd() * 4, gcCount: Math.round(3 + load * 10), gcMs: 4 + load * 18 + rnd() * 3, handles: 40 + Math.round(load * 30), inflight: Math.round(load * 6) });
      }
      b('billing', '2.1.0', 'billing-5c2a:1').runtime.push({ ts, cpu: 4 + load * 12 + rnd() * 3, rss: (95 + load * 10 + rnd() * 3) * 1048576, heapUsed: (40 + load * 8) * 1048576, heapTotal: 70 * 1048576, external: 8e6, elDelayP50: 10.1, elDelayP99: 10.8 + load * 3 + rnd(), elDelayMax: 12 + load * 6, elu: 3 + load * 9, gcCount: 2, gcMs: 2 + load * 4, handles: 22, inflight: Math.round(load * 2) });
      b('shop-worker', '1.2.3', 'worker-1').runtime.push({ ts, cpu: 5 + load * 20 + rnd() * 5, rss: (120 + load * 20 + (hoursIn % 4) * 6) * 1048576, heapUsed: (55 + load * 15) * 1048576, heapTotal: 90 * 1048576, external: 9e6, elDelayP50: 10.3, elDelayP99: 12 + load * 25 + rnd() * 5, elDelayMax: 20 + load * 60, elu: 5 + load * 28, gcCount: 4, gcMs: 6 + load * 10, handles: 30, inflight: 0 });
    }
    // custom metrics every minute
    const load = traffic(m);
    const shop = b('shop-api', m >= release ? '1.5.0' : '1.4.0', shopInstances[0]);
    shop.metrics.push({ ts: m, name: 'orders_created', type: 'counter', labels: { channel: 'web' }, value: Math.round(n * 0.05 * 0.7), count: 1 });
    shop.metrics.push({ ts: m, name: 'orders_created', type: 'counter', labels: { channel: 'mobile' }, value: Math.round(n * 0.05 * 0.3), count: 1 });
    shop.metrics.push({ ts: m, name: 'cart_value_usd', type: 'summary', labels: {}, value: 60 + rnd() * 40, count: 5, sum: (60 + rnd() * 40) * 5 });
    b('shop-worker', '1.2.3', 'worker-1').metrics.push({ ts: m, name: 'queue_depth', type: 'gauge', labels: { queue: 'emails' }, value: Math.round(load * 40 + rnd() * 10) });
    b('shop-worker', '1.2.3', 'worker-1').metrics.push({ ts: m, name: 'queue_depth', type: 'gauge', labels: { queue: 'invoices' }, value: Math.round(load * 12 + rnd() * 4) });
    if ((m - start) % (30 * 60000) === 0) { flush(); onProgress && onProgress((m - start) / (now - start)); await new Promise((r) => setImmediate(r)); }
  }
  flush();
  return { requests: count, release };
}
