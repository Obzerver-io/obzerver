/**
 * MongoDB (the official driver, and Mongoose, which runs on it), with no setup.
 *
 * When a client connects, the driver's own command monitoring is turned on and every command becomes a db span in
 * the request or job that sent it: named like `find orders`, with the command's shape as its statement and every
 * value replaced by ? (orders.find({ status: ?, total: { $gt: ? } }).sort({ createdAt: -1 })). Documents returned or
 * written are counted; a write error in an otherwise successful reply (a duplicate key) fails the span.
 */
import { startSpan, type Span } from '../context';
import { watchMongoPool } from './pools';
import type { AgentHooks } from '../agent-types';

const kPatched = Symbol.for('obzerver.mongo.patched');
const kWatched = Symbol.for('obzerver.mongo.watched');
type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };

/** Driver housekeeping, not the app's queries. */
const SKIP = new Set(['hello', 'ismaster', 'isMaster', 'ping', 'buildInfo', 'buildinfo', 'saslStart', 'saslContinue', 'authenticate', 'getnonce',
  'endSessions', 'killCursors', 'abortTransaction', 'commitTransaction', 'getLastError', 'listDatabases', 'serverStatus', 'connectionStatus']);

const MAX = 2000;

/** A value's shape with every literal as ?: keys and operators stay, numbers in sort/projection and $field refs too. */
export function mongoShape(v: unknown, keepNumbers = false, depth = 0): string {
  if (depth > 6) return '…';
  if (v === null || v === undefined) return '?';
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    // An array of documents (a pipeline, $or) shows each one; an array of values ($in) is one value.
    if (v.every((x) => x && typeof x === 'object' && !Array.isArray(x) && !isLeafObject(x))) {
      return `[${v.slice(0, 20).map((x) => mongoShape(x, keepNumbers, depth + 1)).join(', ')}${v.length > 20 ? ', …' : ''}]`;
    }
    return '?';
  }
  if (typeof v === 'object') {
    if (isLeafObject(v)) return '?';
    // The driver sends some documents as Maps (sort keeps its order that way).
    const entries = v instanceof Map ? [...v.entries()].map(([k, x]) => [String(k), x] as [string, unknown]) : Object.entries(v as Record<string, unknown>);
    if (!entries.length) return '{}';
    return `{ ${entries.slice(0, 25).map(([k, x]) => `${k}: ${mongoShape(x, keepNumbers || /^\$(sort|project|group|sum|avg|min|max|first|last|push|addToSet|count|meta)$/.test(k), depth + 1)}`).join(', ')}${entries.length > 25 ? ', …' : ''} }`;
  }
  if (typeof v === 'string' && /^\$[A-Za-z_][\w.]*$/.test(v)) return v; // a field reference in a pipeline
  if (keepNumbers && typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 1) return String(v);
  if (typeof v === 'boolean' && keepNumbers) return String(v);
  return '?';
}

/** BSON values that are values, not documents: ObjectId, Date, Long, Decimal128, Binary, RegExp, Buffer. */
function isLeafObject(v: object): boolean {
  if (v instanceof Date || v instanceof RegExp || Buffer.isBuffer(v)) return true;
  const bt = (v as { _bsontype?: unknown })._bsontype;
  return typeof bt === 'string' && bt !== 'Document';
}

/** The command as a statement, values taken out; the collection it ran on. */
export function mongoStatement(name: string, cmd: Record<string, any>): { statement: string; collection: string | null } {
  const coll = typeof cmd[name] === 'string' ? cmd[name] : typeof cmd.collection === 'string' ? cmd.collection : null;
  const c = coll ?? '?';
  let s: string;
  switch (name) {
    case 'find':
      s = `${c}.find(${mongoShape(cmd.filter ?? {})}${cmd.projection ? `, ${mongoShape(cmd.projection, true)}` : ''})`
        + (cmd.sort ? `.sort(${mongoShape(cmd.sort, true)})` : '') + (cmd.skip ? '.skip(?)' : '') + (cmd.limit ? '.limit(?)' : '');
      break;
    case 'aggregate': s = `${c}.aggregate(${mongoShape(cmd.pipeline ?? [])})`; break;
    case 'insert': s = `${c}.insert(${mongoShape(Array.isArray(cmd.documents) ? cmd.documents[0] ?? {} : {})})`; break;
    case 'update': {
      const u = Array.isArray(cmd.updates) ? cmd.updates[0] ?? {} : {};
      const opts = [u.upsert ? 'upsert: true' : '', u.multi ? 'multi: true' : ''].filter(Boolean).join(', ');
      s = `${c}.update(${mongoShape(u.q ?? {})}, ${mongoShape(u.u ?? {}, false)}${opts ? `, { ${opts} }` : ''})`;
      break;
    }
    case 'delete': { const d = Array.isArray(cmd.deletes) ? cmd.deletes[0] ?? {} : {}; s = `${c}.delete(${mongoShape(d.q ?? {})}${d.limit === 1 ? ', { limit: 1 }' : ''})`; break; }
    case 'findAndModify': s = `${c}.findAndModify(${mongoShape(cmd.query ?? {})}${cmd.update ? `, ${mongoShape(cmd.update)}` : ''}${cmd.remove ? ', { remove: true }' : ''})`; break;
    case 'count': s = `${c}.count(${mongoShape(cmd.query ?? {})})`; break;
    case 'distinct': s = `${c}.distinct(${typeof cmd.key === 'string' ? cmd.key : '?'}, ${mongoShape(cmd.query ?? {})})`; break;
    case 'getMore': s = `${c}.getMore()`; break;
    default: s = coll ? `${c}.${name}()` : `${name}()`;
  }
  return { statement: s.length > MAX ? `${s.slice(0, MAX)}…` : s, collection: coll };
}

/** Documents a reply returned or wrote. */
function documentsOf(name: string, reply: any): number | undefined {
  if (!reply || typeof reply !== 'object') return undefined;
  const batch = reply.cursor?.firstBatch ?? reply.cursor?.nextBatch;
  if (Array.isArray(batch)) return batch.length;
  if (name === 'findAndModify') return reply.value ? 1 : 0;
  if (typeof reply.n === 'number') return reply.n;
  if (Array.isArray(reply.values)) return reply.values.length;
  return undefined;
}

/** Turn on the driver's command events for one client, once, and record each command as a span. */
function watch(client: any, agent: AgentHooks): void {
  if (!client || client[kWatched]) return;
  client[kWatched] = true;
  if (agent.options.instrument.pools !== false) watchMongoPool(client);
  try { client.monitorCommands = true; } catch { /* older drivers: the option was set at construction or not at all */ }
  const open = new Map<string, Span>();
  const key = (e: any) => `${e.address ?? ''}:${e.connectionId ?? ''}:${e.requestId}`;
  client.on('commandStarted', (e: any) => {
    try {
      const name = String(e.commandName || '');
      if (!name || SKIP.has(name)) return;
      const { statement, collection } = mongoStatement(name, e.command || {});
      const span = startSpan(`${name} ${collection ?? e.databaseName ?? ''}`.trim(), 'db', {
        system: 'mongodb', statement, db: e.databaseName, host: typeof e.address === 'string' ? e.address : undefined,
      });
      if (!span) return;
      if (open.size > 10000) open.clear();
      open.set(key(e), span);
    } catch (err) { agent.debug('mongo commandStarted', err); }
  });
  client.on('commandSucceeded', (e: any) => {
    const span = open.get(key(e));
    if (!span) return;
    open.delete(key(e));
    try {
      const rows = documentsOf(String(e.commandName), e.reply);
      if (rows !== undefined) span.attrs.rows = rows;
      const we = Array.isArray(e.reply?.writeErrors) ? e.reply.writeErrors[0] : null;
      if (we) span.fail(String(we.errmsg ?? `write error ${we.code ?? ''}`));
      else if (e.reply?.writeConcernError) span.fail(String(e.reply.writeConcernError.errmsg ?? 'write concern error'));
    } catch { /* keep the span */ }
    span.finish();
  });
  client.on('commandFailed', (e: any) => {
    const span = open.get(key(e));
    if (!span) return;
    open.delete(key(e));
    span.fail(e.failure ?? 'command failed').finish();
  });
}

export function patchMongo(mongodb: unknown, agent: AgentHooks): boolean {
  const MongoClient = (mongodb as { MongoClient?: { prototype?: Record<string, AnyFn> } })?.MongoClient;
  const proto = MongoClient?.prototype;
  if (!proto || typeof proto.connect !== 'function') return false;
  if (proto.connect[kPatched]) return true;
  const connect = proto.connect;
  // Every client connects first (operations connect it on their own when the app doesn't), so this sees them all.
  proto.connect = function (this: unknown, ...args: unknown[]) {
    watch(this, agent);
    return connect.apply(this, args);
  };
  proto.connect[kPatched] = true;
  return true;
}
