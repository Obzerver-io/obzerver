// GraphQL: operations named after themselves, resolver spans, and errors read from the result, against
// real servers: graphql-http on Express 5, Mercurius on Fastify 5 and Apollo Server 5.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireError, WireSpan } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const received = { traces: [] as WireTrace[], errors: [] as WireError[] };
let collector: http.Server;
let collectorUrl = '';
const portOf = (s: { address(): AddressInfo | string | null }): number => (s.address() as AddressInfo).port;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      received.traces.push(...(body.traces || []));
      received.errors.push(...(body.errors || []));
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  collectorUrl = `http://127.0.0.1:${portOf(collector)}`;
});
after(() => { collector.close(); });

const typeDefs = /* GraphQL */ `
  type Item { sku: String! }
  type Order { id: ID! items: [Item!]! }
  type User { id: ID! }
  type Query { orders: [Order!]! order(id: ID!): Order me: User health: String }
  type Mutation { placeOrder(sku: String!): Order! }
`;

test('GraphQL on Express, Fastify and Apollo: operations, resolver spans and errors', async () => {
  const { default: sdk } = require('../dist/index.js') as { default: Obzerver };
  const obz = sdk.init({ appKey: 'k', endpoint: collectorUrl, serviceId: 'gql', flushInterval: 60000, runtimeMetricsInterval: 60000, spanCollapse: { threshold: 20, keepSlowest: 3 } });
  // Loaded after init, through the loader the SDK hooks.
  const { GraphQLError, buildSchema } = require('graphql') as typeof import('graphql');
  const express = require('express') as typeof import('express');
  const Fastify = require('fastify') as typeof import('fastify').default;
  const mercurius = require('mercurius') as typeof import('mercurius').default;
  const { createHandler } = require('graphql-http/lib/use/express') as typeof import('graphql-http/lib/use/express');
  const { ApolloServer } = require('@apollo/server') as typeof import('@apollo/server');
  const { startStandaloneServer } = require('@apollo/server/standalone') as typeof import('@apollo/server/standalone');

  const resolvers = {
    Query: {
      orders: async () => { await sleep(2); return Array.from({ length: 25 }, (_, i) => ({ id: String(i + 1) })); },
      order: async (_: unknown, { id }: { id: string }) => {
        if (id === '0') throw new Error('orders database is down');
        if (id === '404') throw new GraphQLError('No such order', { extensions: { code: 'NOT_FOUND' } });
        return { id };
      },
      me: (_: unknown, __: unknown, ctx: { user?: string }) => {
        if (!ctx?.user) throw new GraphQLError('Sign in first', { extensions: { code: 'UNAUTHENTICATED' } });
        return { id: ctx.user };
      },
      health: () => 'ok',
    },
    Order: { items: async (o: { id: string }) => { await sleep(1); return [{ sku: `sku-${o.id}` }]; } },
    Mutation: { placeOrder: async (_: unknown, { sku }: { sku: string }) => { await sleep(3); return { id: '99', sku }; } },
  };

  // graphql-http on Express: a schema built from SDL, resolvers attached to its fields.
  const schema = buildSchema(typeDefs);
  for (const [type, fields] of Object.entries(resolvers)) {
    const t = schema.getType(type) as import('graphql').GraphQLObjectType;
    for (const [name, fn] of Object.entries(fields)) t.getFields()[name].resolve = fn as never;
  }
  const app = express();
  app.use(express.json());
  app.all('/graphql', createHandler({ schema }));
  app.get('/health', (_req, res) => { res.send('ok'); });
  const server = await new Promise<http.Server>((r) => { const s = app.listen(0, () => r(s)); });
  const eport = portOf(server);

  // Mercurius on Fastify
  const fapp = Fastify();
  await fapp.register(mercurius, { schema: typeDefs, resolvers: resolvers as never });
  await fapp.listen({ port: 0 });
  const fport = portOf(fapp.server);

  // Apollo Server 5, standalone
  const apollo = new ApolloServer({ typeDefs, resolvers: resolvers as never });
  const { url: apolloUrl } = await startStandaloneServer(apollo, { listen: { port: 0 } });

  const post = async (url: string, body: unknown) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() as Record<string, any> };
  };
  const ex = `http://127.0.0.1:${eport}/graphql`;
  const fy = `http://127.0.0.1:${fport}/graphql`;

  assert.equal((await post(ex, { query: 'query ListOrders { orders { id items { sku } } }' })).json.data.orders.length, 25);
  await post(ex, { query: '{ health me { id } }' });
  const broken = await post(ex, { query: 'query Broken { order(id: "0") { id } }' });
  assert.equal(broken.status, 200, 'GraphQL answers 200 even with errors');
  await post(ex, { query: 'query Missing { order(id: "404") { id } }' });
  await fetch(`http://127.0.0.1:${eport}/health`);
  await post(fy, { query: 'mutation PlaceOrder($sku: String!) { placeOrder(sku: $sku) { id } }', variables: { sku: 'secret-sku' } });
  await post(apolloUrl, { query: 'query A { health } query B { orders { id } }', operationName: 'B' });
  await post(ex, { query: 'query Invalid { nope }' });
  assert.equal((await post(apolloUrl, { query: 'query AlsoInvalid { nope }' })).status, 400);

  await sleep(50);
  await obz.flush();
  const byName = (n: string) => received.traces.find((t) => t.name === n);

  // Named after the operation, grouped under its type.
  const list = byName('QUERY ListOrders')!;
  assert.ok(list, `got ${received.traces.map((t) => t.name).join(', ')}`);
  assert.deepEqual([list.method, list.route, list.path, list.status, list.failed], ['QUERY', 'ListOrders', '/graphql', 200, false]);
  assert.deepEqual({ ...list.graphql, document: undefined }, { type: 'query', operation: 'ListOrders', fields: ['orders'], document: undefined, errors: 0, clientErrors: 0 });
  assert.equal(list.graphql!.document, 'query ListOrders { orders { id items { sku } } }');

  // The operation span, the root resolver under it, and 25 Order.items under that (collapsed).
  const spans = list.spans as WireSpan[];
  const op = spans.find((s) => s.kind === 'graphql')!;
  assert.equal(op.name, 'query ListOrders');
  const orders = spans.find((s) => s.name === 'Query.orders')!;
  assert.deepEqual([orders.kind, orders.parentId], ['resolver', op.id]);
  const items = spans.filter((s) => s.name === 'Order.items');
  assert.ok(items.every((s) => s.parentId === orders.id), 'field resolvers nest under their parent field');
  assert.equal(items.reduce((n, s) => n + (s.count ?? 1), 0), 25);
  assert.ok(items.length < 25, 'repeated resolver spans collapse');
  assert.ok(op.self < op.duration / 2, `the operation's self time leaves out its nested resolvers (${op.self} of ${op.duration})`);
  assert.ok(!spans.some((s) => s.name === 'Order.id' || s.name === 'Item.sku'), 'default resolvers get no span');

  // An anonymous operation is named by its root fields; a client error is handled.
  const anon = byName('QUERY { health, me }')!;
  assert.ok(anon);
  assert.deepEqual([anon.failed, anon.graphql!.clientErrors, anon.graphql!.errors], [false, 1, 0]);

  // A resolver that threw fails the request, though HTTP said 200.
  const b = byName('QUERY Broken')!;
  assert.deepEqual([b.status, b.failed, b.graphql!.errors], [200, true, 1]);
  const bErr = received.errors.find((e) => e.message === 'orders database is down')!;
  assert.deepEqual([bErr.handled, bErr.operation, bErr.traceId], [false, 'QUERY Broken', b.traceId]);

  // NOT_FOUND is the client's: recorded, handled, not a failure.
  const m = byName('QUERY Missing')!;
  assert.deepEqual([m.failed, m.graphql!.clientErrors], [false, 1]);
  assert.equal(received.errors.find((e) => e.message === 'No such order')!.handled, true);

  // Plain routes are untouched.
  assert.ok(byName('GET /health'));

  // Mercurius on Fastify; variables are never sent.
  const place = byName('MUTATION PlaceOrder')!;
  assert.ok(place);
  assert.ok(place.spans!.some((s) => s.name === 'Mutation.placeOrder'));
  assert.ok(!JSON.stringify(place).includes('secret-sku'));

  // Apollo: the operation picked by operationName, and a validation error named from the request.
  assert.ok(byName('QUERY B')!.spans!.some((s) => s.name === 'Query.orders'));
  // A query that fails validation never reaches execute(): named from the parsed request body (Express).
  const inv = byName('QUERY Invalid')!;
  assert.deepEqual([inv.failed, inv.graphql!.clientErrors, inv.spans?.some((x) => x.kind === 'graphql') ?? false], [false, 1, false]);
  // Apollo standalone reads the body itself, so its invalid queries stay plain HTTP.
  assert.ok(byName('POST /'));

  server.close();
  await fapp.close();
  await apollo.stop();
});
