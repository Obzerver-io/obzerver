// 0.21.4. Database servers and their versions, as the SDK reports them (an upgrade shows on the Queries page, in an
// anomaly's evidence and over MCP), and connection-pool waits from apps over OpenTelemetry: "connection wait" spans
// (a .NET DbConnectionInterceptor timing Open()) and SqlClient's pool-timeout exception.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';
import { GRACE_MS } from '../dist/otlp.js';
import { databases, changes, compareVersions } from '../dist/dbservers.js';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { context, trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';

type Json = Record<string, any>;

const payload = (service: string, databases: Json[]) => ({
  sdk: { name: '@obzerver/node', version: 'test' }, service: { id: service, version: '1.0.0', instance: `${service}:1`, databases },
  traces: [], errors: [], logs: [], runtime: [], metrics: [],
});

test('versions compare number by number', () => {
  assert.ok(compareVersions('16.10', '16.9') > 0);
  assert.ok(compareVersions('15.8', '16.4') < 0);
  assert.equal(compareVersions('16.4', '16.4.0'), 0);
});

test('database versions: reported, upgraded, shown and explained', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const ingest = (p: Json) => srv.app.inject({ method: 'POST', url: '/v1/ingest', payload: p, headers: { 'x-obzerver-key': 'k' } });
  const pg = (version: string) => ({ system: 'postgres', host: 'db-primary', db: 'shop', version, detail: `${version} (Debian)` });
  assert.equal((await ingest(payload('shop-api', [pg('15.8'), { system: 'mssql', host: 'sql.local', db: 'orders', version: '16.0.4135' }]))).statusCode, 200);
  await ingest(payload('shop-worker', [pg('15.8')]));
  // The upgrade: the next payloads say 16.4 (for the test, the first sighting of 15.8 moved an hour back).
  srv.db.run("UPDATE db_servers SET first_seen = first_seen - 3600e3, last_seen = last_seen - 1800e3 WHERE version = '15.8'");
  await ingest(payload('shop-api', [pg('16.4')]));
  await ingest(payload('shop-worker', [pg('16.4')]));
  await ingest(payload('billing', [{ system: 'mysql', product: 'MariaDB', host: 'maria', version: '10.11.6' }]));
  // Bad entries are dropped, not stored.
  await ingest(payload('billing', [{ system: 'mysql' }, null, { version: '1' }] as Json[]));

  const now = Date.now();
  const list = (await srv.app.inject({ url: '/api/databases?range=7200000' })).json() as Json[];
  assert.deepEqual(list.map((d) => [d.label, d.version, d.host]), [['MariaDB', '10.11.6', 'maria'], ['PostgreSQL', '16.4', 'db-primary'], ['SQL Server', '16.0.4135', 'sql.local']]);
  const shop = list.find((d) => d.system === 'postgres')!;
  assert.deepEqual(shop.services, ['shop-api', 'shop-worker']);
  assert.deepEqual(shop.versions, ['15.8', '16.4'], 'both versions were in use in the last two hours');
  assert.equal(shop.previous.version, '15.8');
  assert.equal(shop.previous.direction, 'upgrade');
  assert.ok(Math.abs(shop.previous.changedAt - now) < 60e3);
  // A window after the old version's last sighting: one version, still the upgrade from 15.8.
  assert.deepEqual(databases(srv.db, { from: now - 60e3, to: now + 1 }).find((d) => d.system === 'postgres')!.versions, ['16.4']);
  // Per app.
  assert.deepEqual((await srv.app.inject({ url: '/api/databases?range=7200000&service=billing' })).json().map((d: Json) => d.label), ['MariaDB']);

  const ch = changes(srv.db, { from: now - 3600e3, to: now + 1 });
  assert.deepEqual(ch.map((c) => [c.label, c.from, c.to, c.direction, c.services]), [['PostgreSQL', '15.8', '16.4', 'upgrade', ['shop-api', 'shop-worker']]]);
  assert.equal(changes(srv.db, { from: now - 3600e3, to: now + 1, services: ['billing'] }).length, 0);

  // Over MCP.
  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const call = (name: string, args: Json) => srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const out = JSON.parse((await call('list_databases', { minutes: 120 })).json().result.content[0].text) as Json[];
  assert.equal(out.find((d) => d.system === 'postgres')?.previous.version, '15.8');
  await srv.app.close();
});

/** An ASP.NET Core app's requests over OTLP: one waits 40 ms for a connection, one finds a free one, one times out. */
function dotnetRequests() {
  const mem = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'orders-api', 'service.version': '3.1.0', 'telemetry.sdk.language': 'dotnet', 'telemetry.sdk.version': '1.10.0' }),
    spanProcessors: [new SimpleSpanProcessor(mem)],
  });
  const tracer = provider.getTracer('Microsoft.AspNetCore');
  const t = Date.now() - 5000;
  const request = (at: number, wait: number | null, timeout = false) => {
    const root = tracer.startSpan('GET api/orders/{id}', { kind: SpanKind.SERVER, startTime: at, attributes: { 'http.request.method': 'GET', 'http.route': 'api/orders/{id}', 'url.path': '/api/orders/7' } });
    const ctx = trace.setSpan(context.active(), root);
    if (wait != null) {
      tracer.startSpan('connection wait', { startTime: at + 1, attributes: { 'db.system.name': 'microsoft.sql_server', 'db.client.connection.pool.max': 100 } }, ctx).end(at + 1 + wait);
      const q = tracer.startSpan('orders', { kind: SpanKind.CLIENT, startTime: at + 2 + wait, attributes: { 'db.system.name': 'microsoft.sql_server', 'db.query.text': 'SELECT * FROM Orders WHERE Id = @id' } }, ctx);
      q.end(at + 6 + wait);
      root.setAttribute('http.response.status_code', 200);
      root.end(at + 8 + wait);
    } else if (timeout) {
      // No interceptor: Open() throws after 15 s and ASP.NET Core records the exception on the request.
      root.addEvent('exception', { 'exception.type': 'System.InvalidOperationException', 'exception.message': 'Timeout expired.  The timeout period elapsed prior to obtaining a connection from the pool.  This may have occurred because all pooled connections were in use and max pool size was reached.', 'exception.stacktrace': 'System.InvalidOperationException: Timeout expired.\n   at Microsoft.Data.SqlClient.SqlConnection.OpenAsync()\n   at Orders.Api.OrdersController.Get(Int32 id) in /src/Orders.Api/OrdersController.cs:line 21' }, at + 15000);
      root.setStatus({ code: SpanStatusCode.ERROR });
      root.setAttribute('http.response.status_code', 500);
      root.end(at + 15003);
    }
  };
  request(t - 15000, null, true);
  request(t, 40);
  request(t + 100, 0.2); // a free connection: under 1 ms, left out
  return mem.getFinishedSpans();
}

test('.NET over OpenTelemetry: connection waits and pool timeouts in the Connection pools card', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const res = await srv.app.inject({ method: 'POST', url: '/v1/traces', payload: Buffer.from(ProtobufTraceSerializer.serializeRequest(dotnetRequests())!), headers: { 'content-type': 'application/x-protobuf', 'x-obzerver-key': 'k' } });
  assert.equal(res.statusCode, 200);
  await new Promise((r) => setTimeout(r, GRACE_MS + 700));
  const pools = (await srv.app.inject({ url: '/api/pools?range=3600000' })).json() as Json[];
  assert.equal(pools.length, 1);
  const p = pools[0];
  assert.deepEqual([p.service, p.name, p.system, p.waits, p.failures, p.size], ['orders-api', 'connection wait (mssql)', 'mssql', 2, 1, 100]);
  assert.ok(p.max >= 14990, 'the timed-out one waited until the exception');
  assert.deepEqual(p.operations.map((o: Json) => o.name), ['GET api/orders/{id}']);
  // In the request's waterfall, under the request.
  const ops = (await srv.app.inject({ url: '/api/operations?kind=http&range=3600000' })).json() as Json[];
  assert.equal(ops[0].calls, 3);
  await srv.app.close();
});
