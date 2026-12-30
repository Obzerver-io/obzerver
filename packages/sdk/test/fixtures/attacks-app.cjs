// An app behind a proxy on the same machine, asked the ways attackers ask.
const http = require('node:http');
const [,, collector, mode] = process.argv;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
(async () => {
  const obzerver = require('../../dist/index.js').default.init({ appKey: 'obz_live_x', endpoint: collector, serviceId: 'shop', flushInterval: 60000, runtimeMetricsInterval: 60000,
    ...(mode === 'custom' ? { security: { signInRoutes: ['POST /enter'], clientAddress: false }, http: { queryValues: false } } : {}) });
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.post(['/auth/login', '/enter'], (req, res) => res.status(req.body.password === 'right' ? 200 : 401).json({}));
  app.get('/orders/:id', (_q, res) => res.json({}));
  app.get('/spa/.env', (_q, res) => res.type('html').send('<html></html>'));
  app.get('/.env', (_q, res) => res.type('text/plain').send('DB=1'));
  const port = await listen(http.createServer(app));
  const ask = (method, path, { body, xff } = {}) => new Promise((done) => {
    const r = http.request({ port, host: '127.0.0.1', method, path, headers: { 'content-type': 'application/json', ...(xff ? { 'x-forwarded-for': xff } : {}) } }, (x) => { x.resume(); x.on('end', done); });
    r.end(body ? JSON.stringify(body) : undefined);
  });
  await ask('POST', '/auth/login', { body: { email: 'Dana@Acme.io', password: 'wrong' }, xff: '6.6.6.6, 203.0.113.9, 10.0.0.2' });
  await ask('POST', '/auth/login?ok', { body: { email: 'dana@acme.io', password: 'right' }, xff: '203.0.113.9' });
  await ask('POST', '/enter', { body: { username: 'dana', password: 'wrong' }, xff: '203.0.113.9' });
  await ask('GET', "/orders/1?q=1%27%20OR%20%271%27=%271", { xff: '203.0.113.9' });
  await ask('GET', '/orders/2?q=lamp', { xff: '203.0.113.9' });
  await ask('GET', '/spa/.env', { xff: '203.0.113.9' });
  await ask('GET', '/.env', { xff: '203.0.113.9' });
  await obzerver.flush();
  process.exit(0);
})();
