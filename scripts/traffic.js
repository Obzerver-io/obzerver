// Sends realistic traffic to the example shop. Usage: node scripts/traffic.js [rps=8] [seconds=0 (forever)]
const SHOP = process.env.SHOP_URL || 'http://localhost:3001';
const BILLING = process.env.BILLING_URL || 'http://localhost:3002';
const rps = Number(process.argv[2] || 8);
const seconds = Number(process.argv[3] || 0);
const domains = ['acme.io', 'globex.com', 'initech.dev', 'umbrella.co', 'hooli.xyz'];
const users = Array.from({ length: 40 }, (_, i) => `user${i + 1}@${domains[i % domains.length]}`);
const pick = (a) => a[Math.floor(Math.random() * a.length)];

const actions = [
  [25, () => ({ url: `/products?category=${pick(['all', 'shoes', 'shirts', 'hats'])}` })],
  [15, () => ({ url: `/products/${Math.random() < 0.04 ? 9999 : 1 + Math.floor(Math.random() * 120)}` })],
  [12, () => ({ url: '/orders', user: true })],
  [6, () => ({ url: `/orders/${1 + Math.floor(Math.random() * 400)}`, user: true })],
  [10, () => ({ url: '/checkout', method: 'POST', user: true, body: { items: [{ productId: 1 + Math.floor(Math.random() * 120), qty: 1 + Math.floor(Math.random() * 3) }], coupon: Math.random() < 0.15 ? pick(['WELCOME10', 'BLACKFRIDAY']) : undefined } })],
  [6, () => ({ url: `/search?q=${pick(['Product 1', 'duct 7', 'xyz', 'Product'])}` })],
  [3, () => ({ url: '/auth/login', method: 'POST', body: { password: Math.random() < 0.1 ? 'wrong' : 'ok' } })],
  [1, () => ({ url: '/slow' })],
  [4, () => ({ url: '/invoices', base: BILLING, user: true })],
];
const total = actions.reduce((n, [w]) => n + w, 0);

async function once() {
  let r = Math.random() * total;
  const [, make] = actions.find(([w]) => (r -= w) < 0) || actions[0];
  const a = make();
  const headers = { 'content-type': 'application/json' };
  if (a.user) headers['x-user'] = pick(users);
  if (Math.random() < 0.3) headers['x-channel'] = 'mobile';
  try {
    const res = await fetch((a.base || SHOP) + a.url, { method: a.method || 'GET', headers, body: a.body ? JSON.stringify(a.body) : undefined });
    await res.arrayBuffer();
    return res.status;
  } catch (e) {
    return e.code || 'ERR';
  }
}

const started = Date.now();
let sent = 0;
const stats = {};
const timer = setInterval(() => {
  for (let i = 0; i < rps / 4; i++) once().then((s) => { stats[s] = (stats[s] || 0) + 1; });
  sent += rps / 4;
  if (seconds && Date.now() - started > seconds * 1000) { clearInterval(timer); setTimeout(() => { console.log('done', sent, stats); }, 2500); }
}, 250);
setInterval(() => console.log(`[traffic] sent ${sent}`, JSON.stringify(stats)), 10000).unref();
