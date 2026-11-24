// GraphQL: every GraphQL server for Express and Fastify (Apollo Server, Mercurius, graphql-yoga, graphql-http,
// express-graphql) runs operations through graphql-js's execute(). Wrapping it gives each request:
//   - its operation as the name: `query GetOrders` instead of `POST /graphql`,
//   - a span for the operation and one per resolver the schema defines, nested by field path
//     (repeated field resolvers collapse like any repeated spans),
//   - the errors in the result: a resolver that threw fails the request even though HTTP says 200,
//     while client errors (bad input, unauthenticated, not found) are recorded as handled.
import * as path from 'node:path';
import { als, Span } from '../context';
import type { GraphqlInfo } from '../protocol';
import type { AgentHooks } from '../agent-types';

type Json = Record<string, any>;
interface PathNode { prev?: PathNode; key: string | number }

/** Error codes (Apollo, graphql-yoga, NestJS) that mean the client asked for something it can't have. */
const CLIENT_CODES = new Set(['BAD_USER_INPUT', 'GRAPHQL_VALIDATION_FAILED', 'GRAPHQL_PARSE_FAILED', 'UNAUTHENTICATED', 'FORBIDDEN', 'NOT_FOUND',
  'PERSISTED_QUERY_NOT_FOUND', 'PERSISTED_QUERY_NOT_SUPPORTED', 'OPERATION_RESOLUTION_FAILURE', 'BAD_REQUEST', 'CONFLICT', 'TOO_MANY_REQUESTS']);

/** What graphql-js's execute() was asked to run, read from the parsed document. */
export function describeOperation(document: Json | undefined, operationName?: string | null): Omit<GraphqlInfo, 'errors' | 'clientErrors'> | null {
  const ops = ((document?.definitions as Json[]) || []).filter((d) => d.kind === 'OperationDefinition');
  const op = operationName ? ops.find((d) => d.name?.value === operationName) : ops.length === 1 ? ops[0] : null;
  if (!op) return null;
  const fields = ((op.selectionSet?.selections as Json[]) || []).filter((s) => s.kind === 'Field').map((s) => String(s.name?.value));
  return { type: op.operation, operation: op.name?.value ?? null, fields };
}

/** The route-like name a GraphQL request is grouped by: the operation name, or its root fields when it has none. */
export function operationLabel(g: Pick<GraphqlInfo, 'operation' | 'fields'>): string {
  if (g.operation) return g.operation;
  const f = g.fields.slice(0, 3).join(', ');
  return `{ ${f}${g.fields.length > 3 ? ', …' : ''} }`;
}

/** Best effort for requests that never reached execute() (a parse or validation error): name them from the body. */
export function operationFromBody(body: unknown): Omit<GraphqlInfo, 'errors' | 'clientErrors'> | null {
  const b = (Array.isArray(body) ? body[0] : body) as Json | null;
  if (!b || typeof b !== 'object' || typeof b.query !== 'string') return null;
  const m = /^\s*(query|mutation|subscription)\b\s*([_A-Za-z][_0-9A-Za-z]*)?/.exec(b.query.replace(/#[^\n]*/g, ''));
  const type = (m?.[1] as GraphqlInfo['type']) || 'query';
  const operation = (typeof b.operationName === 'string' && b.operationName) || m?.[2] || null;
  const root = /\{\s*([_A-Za-z][_0-9A-Za-z]*)/.exec(b.query);
  return { type, operation, fields: root ? [root[1]] : [] };
}

/** A resolver that threw (a server error) or a client error (bad input, unauthenticated, …)? */
export function isClientError(err: Json): boolean {
  const code = err?.extensions?.code ?? err?.originalError?.extensions?.code;
  if (typeof code === 'string' && CLIENT_CODES.has(code)) return true;
  const orig = err?.originalError as Json | undefined;
  const status = orig?.status ?? orig?.statusCode ?? orig?.response?.statusCode ?? err?.extensions?.http?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

const pathKey = (p: PathNode | undefined): string => {
  const parts: (string | number)[] = [];
  for (let n = p; n; n = n.prev) parts.push(n.key);
  return parts.reverse().join('.');
};

/** Errors the client caused (bad input, unauthenticated, …): recorded as handled, like a 4xx. */
export const CLIENT_ERRORS = new WeakSet<object>();
/** Resolver span ids by field path, per operation span (a batch runs several operations in one request). */
const PATHS = new WeakMap<Span, Map<string, string>>();
/** The operation span a span belongs to. */
const OP_OF = new WeakMap<Span, Span>();

export function patchGraphql(agent: AgentHooks, graphqlEntry: string): boolean {
  // graphql's index re-exports execute through getters, so patch the module that defines it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(path.join(path.dirname(graphqlEntry), 'execution', 'execute.js')) as Json;
  if (!mod || typeof mod.execute !== 'function' || mod.execute.__obzerver) return false;
  const original = mod.execute as (...a: unknown[]) => unknown;
  const opts = agent.options.graphql;
  const wrapped = function (this: unknown, ...argv: unknown[]) {
    const store = als.getStore();
    if (!store || store.trace.finished || store.trace.kind !== 'http') return original.apply(this, argv);
    // graphql 16 takes one object; 15 also accepted positional arguments.
    const args: Json = argv.length === 1 && argv[0] && typeof argv[0] === 'object' && 'schema' in (argv[0] as Json)
      ? { ...(argv[0] as Json) }
      : { schema: argv[0], document: argv[1], rootValue: argv[2], contextValue: argv[3], variableValues: argv[4], operationName: argv[5], fieldResolver: argv[6], typeResolver: argv[7] };
    const op = describeOperation(args.document, args.operationName);
    if (!op) return original.apply(this, argv);
    const trace = store.trace;
    const label = operationLabel(op);
    const prev = trace.graphql;
    trace.graphql = prev
      ? { ...prev, batch: (prev.batch ?? 1) + 1 }
      : { ...op, errors: 0, clientErrors: 0, document: opts.captureDocument ? documentText(args.document) : undefined };
    const span = new Span(trace, `${op.type} ${label}`, 'graphql', store.span ? store.span.id : null, { type: op.type, operation: op.operation, fields: op.fields });
    if (opts.resolverSpans) wrapSchema(args.schema);
    PATHS.set(span, new Map());
    OP_OF.set(span, span);
    const finish = (result: unknown) => {
      const errors = (result as Json | null)?.errors as Json[] | undefined;
      if (errors?.length) {
        for (const e of errors) {
          const raw = (e.originalError ?? e) as object;
          if (isClientError(e)) { trace.graphql!.clientErrors++; if (raw && typeof raw === 'object') CLIENT_ERRORS.add(raw); }
          else trace.graphql!.errors++;
          agent.recordRequestError(trace, raw);
        }
        if (trace.graphql!.errors) span.fail(errors.find((e) => !isClientError(e)));
      }
      span.finish();
      return result;
    };
    return als.run({ trace, span }, () => {
      let out: unknown;
      try { out = original.call(this, argv.length === 1 ? argv[0] : args); } catch (e) { span.fail(e).finish(); throw e; }
      if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
        return (out as Promise<unknown>).then(finish, (e: unknown) => { span.fail(e).finish(); throw e; });
      }
      return finish(out);
    });
  } as typeof original & { __obzerver?: boolean };
  wrapped.__obzerver = true;
  try { mod.execute = wrapped; } catch { Object.defineProperty(mod, 'execute', { value: wrapped, configurable: true, writable: true, enumerable: true }); }
  if (mod.execute !== wrapped) return false;
  return true;
}

/** The query text, minus comments and extra whitespace, cut to 4 KB. Literal values are kept; variables are not sent. */
function documentText(document: Json | undefined): string | undefined {
  const src = document?.loc?.source?.body;
  if (typeof src !== 'string') return undefined;
  const t = src.replace(/#[^\n]*/g, '').replace(/\s+/g, ' ').trim();
  return t.length > 4000 ? `${t.slice(0, 4000)}…` : t;
}

const WRAPPED = new WeakSet<object>();

/** Give every resolver the schema defines a span (default property resolvers are left alone: they only read a field). */
function wrapSchema(schema: Json | undefined): void {
  if (!schema || typeof schema.getTypeMap !== 'function' || WRAPPED.has(schema)) return;
  WRAPPED.add(schema);
  const types = schema.getTypeMap() as Record<string, Json>;
  for (const [typeName, type] of Object.entries(types)) {
    if (typeName.startsWith('__') || typeof type.getFields !== 'function') continue;
    const fields = type.getFields() as Record<string, Json>;
    for (const [fieldName, field] of Object.entries(fields)) {
      if (typeof field.resolve !== 'function' || field.resolve.__obzerver) continue;
      field.resolve = wrapResolver(field.resolve, `${typeName}.${fieldName}`);
    }
  }
}

function wrapResolver(resolve: (...a: unknown[]) => unknown, name: string) {
  const w = function (this: unknown, source: unknown, args: unknown, context: unknown, info: Json) {
    // Resolvers run inside the operation's context (execute() set it), so the active span leads to the operation.
    const store = als.getStore();
    const opSpan = store?.span ? OP_OF.get(store.span) : undefined;
    const paths = opSpan ? PATHS.get(opSpan) : undefined;
    if (!store || !opSpan || !paths || store.trace.finished) return resolve.call(this, source, args, context, info);
    // Nest under the nearest ancestor field that has a span (list indexes have none).
    let parentId = opSpan.id;
    for (let p = (info?.path as PathNode | undefined)?.prev; p; p = p.prev) {
      const id = paths.get(pathKey(p));
      if (id) { parentId = id; break; }
    }
    const span = new Span(store.trace, name, 'resolver', parentId, { field: info?.fieldName, type: info?.parentType?.name });
    OP_OF.set(span, opSpan);
    paths.set(pathKey(info?.path as PathNode | undefined), span.id);
    return als.run({ trace: store.trace, span }, () => {
      let out: unknown;
      try { out = resolve.call(this, source, args, context, info); } catch (e) { span.fail(e).finish(); throw e; }
      if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
        return (out as Promise<unknown>).then((v) => { span.finish(); return v; }, (e: unknown) => { span.fail(e).finish(); throw e; });
      }
      span.finish();
      return out;
    });
  } as typeof resolve & { __obzerver?: boolean };
  w.__obzerver = true;
  return w;
}
