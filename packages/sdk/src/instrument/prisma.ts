// Prisma: every Prisma version reports its work through a tracing helper it looks up on globalThis (the hook
// @prisma/instrumentation uses). Obzerver registers itself as that helper, so nothing is installed or configured:
// - each Prisma Client call (`prisma.user.findMany()`) is an "orm" span named User.findMany;
// - the SQL it runs is a "db" span under it, marked `via: 'User.findMany'`. Prisma 7 (and 6.16+ with driver
//   adapters) report SQL through runInChildSpan("db_query"); older versions run SQL in their Rust engine and hand
//   the engine's spans back through dispatchEngineSpans.
// While a Prisma db_query span is open, the pg/mysql2/... patches don't record the same statement again.
import { als, Span, isThenable, traceparentFor } from '../context';
import { normalizeSql, summarizeSql } from './db';

type HrTime = [number, number];
interface EngineSpan { id: string; parentId: string | null; name: string; startTime: HrTime; endTime: HrTime; kind?: string; attributes?: Record<string, unknown> }
type SpanOptions = string | { name: string; attributes?: Record<string, unknown>; internal?: boolean; active?: boolean; kind?: unknown };

const SYSTEMS: Record<string, string> = {
  postgresql: 'postgres', postgres: 'postgres', cockroachdb: 'cockroachdb', mysql: 'mysql', mariadb: 'mysql', sqlite: 'sqlite',
  sqlserver: 'mssql', mssql: 'mssql', 'microsoft.sql_server': 'mssql', mongodb: 'mongodb',
};
const systemOf = (v: unknown): string | undefined => (typeof v === 'string' ? SYSTEMS[v.toLowerCase()] ?? v.toLowerCase() : undefined);
const hrMs = (t: HrTime | undefined): number | null => (Array.isArray(t) && t.length === 2 ? t[0] * 1000 + t[1] / 1e6 : null);

/**
 * A Prisma error as one readable line: "P2002 Unique constraint failed on the fields: (`email`)". Prisma's own
 * message starts with "Invalid `prisma.user.create()` invocation in /path/file.ts:12:3" and a code excerpt.
 */
export function prismaErrorText(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | undefined;
  const msg = String(e?.message ?? err ?? 'error');
  const lines = msg.split('\n').map((l) => l.trim()).filter(Boolean);
  const body = lines.filter((l) => !/^Invalid `.*` invocation/.test(l) && !/^→?\s*\d+\s/.test(l) && !/^at\s/.test(l)).pop() ?? lines.pop() ?? msg;
  const code = typeof e?.code === 'string' && /^P\d{4}$/.test(e.code) ? e.code : null;
  return (code && !body.startsWith(code) ? `${code} ${body}` : body).slice(0, 500);
}

function finishWith<T>(span: Span, out: T): T {
  if (isThenable(out)) {
    return (out as unknown as Promise<unknown>).then(
      (v) => { span.finish(); return v; },
      (err: unknown) => { span.error = prismaErrorText(err); span.finish(); throw err; },
    ) as unknown as T;
  }
  span.finish();
  return out;
}

/** The Prisma call a span belongs to: itself, or the nearest open "orm" span above the current one. */
function currentOrm(): Span | null {
  const s = als.getStore()?.span;
  return s && s.kind === 'orm' ? s : null;
}

const helper = {
  isEnabled: () => true,
  getTraceParent: () => {
    const st = als.getStore();
    return st && !st.trace.finished ? traceparentFor(st.trace, st.span) : '00-10-10-00';
  },
  getActiveContext: () => undefined,

  runInChildSpan<T>(options: SpanOptions, callback: (...a: unknown[]) => T): T {
    const o = typeof options === 'string' ? { name: options } : options;
    const store = als.getStore();
    if (!store || store.trace.finished || o.internal) return callback();
    const a = o.attributes ?? {};
    if (o.name === 'operation') {
      if (onUse) { onUse(); onUse = null; }
      const name = String(a.name ?? (a.model ? `${a.model}.${a.method}` : a.method ?? 'prisma'));
      const span = new Span(store.trace, name, 'orm', store.span ? store.span.id : null, { orm: 'prisma', statement: name, model: a.model, method: a.method });
      return als.run({ trace: store.trace, span }, () => {
        try { return finishWith(span, callback()); } catch (err) { span.error = prismaErrorText(err); span.finish(); throw err; }
      });
    }
    if (o.name === 'db_query') {
      const text = typeof a['db.query.text'] === 'string' ? a['db.query.text'] : typeof a['db.statement'] === 'string' ? a['db.statement'] : null;
      if (!text) return callback();
      const orm = currentOrm();
      const system = systemOf(a['db.system.name'] ?? a['db.system']);
      if (orm && system && !orm.attrs.system) orm.attrs.system = system;
      const norm = normalizeSql(text, system);
      const span = new Span(store.trace, summarizeSql(norm), 'db', store.span ? store.span.id : null,
        { system, statement: norm, orm: 'prisma', ...(orm ? { via: orm.name } : {}) });
      return als.run({ trace: store.trace, span }, () => {
        try { return finishWith(span, callback()); } catch (err) { span.fail(err).finish(); throw err; }
      });
    }
    return callback(); // serialize, compile, connect, transactions: not worth a row of their own
  },

  /** Prisma ≤6 with the Rust engine: the engine's spans for one call, sent back when it's done. */
  dispatchEngineSpans(spans: EngineSpan[]) {
    if (!Array.isArray(spans)) return;
    const orm = currentOrm();
    const parent = orm ?? als.getStore()?.span ?? null;
    if (!parent || !parent.trace || parent.trace.finished) return;
    // If a driver patch already recorded this call's SQL (driver adapters on Prisma 6), don't count it twice.
    if (orm && parent.trace.spans.some((s) => s.kind === 'db' && s.parentId === orm.id)) return;
    for (const e of spans) {
      if (!/db_query$/.test(e.name)) continue;
      const a = e.attributes ?? {};
      const text = a['db.query.text'] ?? a['db.statement'];
      if (typeof text !== 'string' || !text) continue;
      const system = systemOf(a['db.system.name'] ?? a['db.system']);
      if (orm && system && !orm.attrs.system) orm.attrs.system = system;
      const norm = normalizeSql(text, system);
      const span = new Span(parent.trace, summarizeSql(norm), 'db', parent.id, { system, statement: norm, orm: 'prisma', ...(orm ? { via: orm.name } : {}) });
      const s = hrMs(e.startTime), en = hrMs(e.endTime);
      if (s !== null && en !== null && en >= s) { span.start = s; span.end = en; } else span.finish();
    }
  },
};

const KEYS = ['PRISMA_INSTRUMENTATION', 'V5_PRISMA_INSTRUMENTATION', 'V6_PRISMA_INSTRUMENTATION', 'V7_PRISMA_INSTRUMENTATION', 'V8_PRISMA_INSTRUMENTATION'];

/** Registers Obzerver as Prisma's tracing helper, unless an OpenTelemetry Prisma instrumentation already is. */
let onUse: (() => void) | null = null;

export function installPrisma(used?: () => void): boolean {
  onUse = used ?? null;
  const g = globalThis as Record<string, { helper?: unknown } | undefined>;
  if (KEYS.some((k) => g[k]?.helper && g[k]!.helper !== helper)) return false;
  for (const k of KEYS) g[k] = { helper };
  return true;
}
