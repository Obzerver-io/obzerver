// GraphQL requests on the server: stored with their operation, listed in their own tab, charted separately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
let n = 0;
const id = () => (++n).toString(16).padStart(32, '0');
const trace = (o: Json) => ({
  traceId: id(), spanId: id().slice(16), parentSpanId: null, kind: 'http', path: '/graphql', status: 200, ts: Date.now() - 1000, duration: 30,
  userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true, ...o,
});
const gql = (type: string, operation: string, extra: Json = {}) => trace({
  name: `${type.toUpperCase()} ${operation}`, method: type.toUpperCase(), route: operation,
  graphql: { type, operation, fields: ['orders'], document: `${type} ${operation} { orders { id } }`, errors: extra.failed ? 1 : 0, clientErrors: 0, junk: 'dropped' },
  spans: [{ id: 'r', parentId: null, name: 'x', kind: 'request', start: 0, duration: 30, self: 1 }, { id: 'g', parentId: 'r', name: `${type} ${operation}`, kind: 'graphql', start: 1, duration: 25, self: 2 }, { id: 'q', parentId: 'g', name: 'Query.orders', kind: 'resolver', start: 2, duration: 20, self: 20 }],
  ...extra,
});

test('GraphQL operations: stored, split from HTTP routes, charted and listed over MCP', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const traces = [
    gql('query', 'GetOrders'), gql('query', 'GetOrders'), gql('mutation', 'PlaceOrder', { failed: true, errorMessage: '1 GraphQL error in the response' }),
    gql('subscription', 'OrderUpdated'), trace({ name: 'GET /health', method: 'GET', route: '/health', path: '/health' }),
  ];
  const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: 't', version: '0' }, service: { id: 'api', instance: 'a' }, traces } as never });
  assert.equal(r.statusCode, 200);
  const get = async (url: string) => (await srv.app.inject({ url })).json() as any;

  const all = await get('/api/operations?kind=http&range=3600000');
  assert.equal(all.length, 4);
  const graphql = await get('/api/operations?kind=http&protocol=graphql&range=3600000');
  assert.deepEqual(graphql.map((o: Json) => o.name).sort(), ['MUTATION PlaceOrder', 'QUERY GetOrders', 'SUBSCRIPTION OrderUpdated']);
  assert.equal(graphql.find((o: Json) => o.name === 'SUBSCRIPTION OrderUpdated').method, 'SUBSCRIPTION', 'not cut to 10 characters');
  assert.equal(graphql.find((o: Json) => o.name === 'MUTATION PlaceOrder').failureRate, 100);
  assert.deepEqual((await get('/api/operations?kind=http&protocol=http&range=3600000')).map((o: Json) => o.name), ['GET /health']);

  const series = await get('/api/operations/series?protocol=graphql&range=3600000');
  assert.equal(series.points.reduce((s: number, p: Json) => s + p.count, 0), 4);
  assert.equal(series.points.reduce((s: number, p: Json) => s + p.failed, 0), 1);
  assert.equal((await get('/api/operations/series?protocol=http&range=3600000')).points.reduce((s: number, p: Json) => s + p.count, 0), 1);

  const row = srv.db.get<{ id: number }>("SELECT id FROM traces WHERE name = 'MUTATION PlaceOrder'")!;
  const ex = await get(`/api/executions/${row.id}`);
  assert.deepEqual(ex.execution.graphql, { type: 'mutation', operation: 'PlaceOrder', fields: ['orders'], document: 'mutation PlaceOrder { orders { id } }', errors: 1, clientErrors: 0 });
  assert.deepEqual(ex.waterfall.spans.map((s: Json) => s.kind).filter((k: string) => k !== 'request'), ['graphql', 'resolver']);
  // Resolver spans are the app's own code, so they count as events (the operation span too).
  assert.equal((await get('/api/usage')).kinds.spans, 8);

  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const mcp = (await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_operations', arguments: { protocol: 'graphql', minutes: 60 } } } })).json();
  assert.deepEqual(JSON.parse(mcp.result.content[0].text).map((o: Json) => o.name).sort(), ['MUTATION PlaceOrder', 'QUERY GetOrders', 'SUBSCRIPTION OrderUpdated']);
  await srv.app.close();
});
