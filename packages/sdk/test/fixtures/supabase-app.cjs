// An app whose data client copied `fetch` before Obzerver started (as supabase-js does in createClient()) or after.
const http = require('node:http');
const [,, order, collector] = process.argv;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
(async () => {
  const seenHeaders = [];
  const rest = http.createServer((q, r) => {
    seenHeaders.push(q.headers.traceparent ?? null);
    if (q.url.includes('/rest/v1/events')) {
      r.writeHead(406, { 'content-type': 'application/json', 'proxy-status': 'PostgREST; error=PGRST116' });
      return r.end(JSON.stringify({ code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object' }));
    }
    r.writeHead(200, { 'content-type': 'application/json', 'content-range': '0-2/*' });
    r.end('[1,2,3]');
  });
  const base = `http://127.0.0.1:${await listen(rest)}`;
  let client = order === 'before' ? fetch : null;
  const obzerver = require('../../dist/index.js').default.init({ appKey: 'k', endpoint: collector, serviceId: 'supa', flushInterval: 60000, runtimeMetricsInterval: 60000 });
  client ??= fetch;
  const express = require('express');
  const app = express();
  app.get('/events/:id', async function getEvent(req, res) {
    const r = await client(`${base}/rest/v1/events?select=*&id=eq.${req.params.id}`, { headers: { apikey: 'k' } });
    if (!r.ok) { const e = await r.json(); console.error('load event failed:', e.message); return res.status(500).json({ error: e.message }); }
    res.json(await r.json());
  });
  app.get('/cities', async (_q, res) => { res.json(await (await client(`${base}/rest/v1/cities?select=id,name&country=eq.secret-country&limit=3`)).json()); });
  app.get('/other', async (_q, res) => { await (await client(`${base}/hello?x=1`)).text(); res.json({}); });
  app.get('/caught', (_q, res) => { try { throw new RangeError('out of range'); } catch (e) { console.error('caught', e); } res.status(500).end(); });
  app.get('/recovered', (_q, res) => { console.error('cache down, using the database'); res.json({}); });
  app.get('/quiet', (_q, res) => { res.status(503).end(); });
  const port = await listen(http.createServer(app));
  // From outside any request, with the SDK's own marker so the caller isn't recorded.
  const get = (p) => new Promise((done) => http.get({ port, host: '127.0.0.1', path: p }, (r) => { r.resume(); r.on('end', done); }));
  for (const p of ['/events/42', '/cities', '/other', '/caught', '/recovered', '/quiet']) await get(p);
  await obzerver.flush();
  process.stderr.write(`HEADERS ${JSON.stringify(seenHeaders)}\n`);
  process.exit(0);
})();
