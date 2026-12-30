// OpenTelemetry (OTLP/HTTP) traces in, Obzerver executions out.
//
// Apps in any language can report with the official OpenTelemetry SDKs: they POST ExportTraceServiceRequest to
// /v1/traces, as protobuf (the SDKs' default) or JSON. Here the spans are decoded (a small protobuf reader for
// the trace schema; no generated code, no dependency) and mapped onto what the Node SDK sends:
//
//   - a SERVER span is a request, a CONSUMER span a job run: one execution each, with the span's service;
//   - the spans under it, down to the next SERVER/CONSUMER span, are its spans: CLIENT spans with `db.*` are
//     queries, CLIENT spans with `http.*`/`url.*` are outbound calls, the rest are methods;
//   - `exception` events become errors (grouped by class and in-app frames, like the SDK's);
//   - the resource gives the app (`service.name`), version, environment, instance and runtime, and the
//     instrumentation scopes the frameworks shown next to it.
//
// Exporters send spans as they end, several exports at once, so a request's spans can come before or just after
// the request's own span. Spans are kept by trace, and a request is written GRACE_MS after its span came, with
// every span of its trace that came by then (per project; spans with no request wait up to a minute).
import { sqlShape, sqlName, mssqlErrorText } from './sqlshape.js';
import crypto from 'node:crypto';
import type { IngestPayload, WireError, WireSpan, WireTrace, StackFrame, SpanKind } from '@obzerver/node/protocol';

// ---------------------------------------------------------------- decoded spans

export type Attrs = Record<string, unknown>;
export interface OtelSpan {
  traceId: string; spanId: string; parentId: string | null; name: string;
  /** 0 unspecified, 1 internal, 2 server, 3 client, 4 producer, 5 consumer */
  kind: number;
  start: number; end: number; attrs: Attrs;
  /** 0 unset, 1 ok, 2 error */
  status: number; statusMessage: string;
  events: Array<{ name: string; time: number; attrs: Attrs }>;
  scope: string;
}
export interface OtelResource { attrs: Attrs; spans: OtelSpan[]; scopes: string[] }

// ---------------------------------------------------------------- protobuf

/** Reads protobuf wire format: varints, fixed 32/64-bit numbers and length-delimited fields. */
export class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array, readonly end = buf.length) {}
  get more(): boolean { return this.pos < this.end; }
  varint(): number {
    // Up to 64 bits, as a float: exact to 2^53, close enough beyond (only counts and enums are read this way).
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      const b = this.buf[this.pos++];
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    throw new Error('Malformed varint');
  }
  /** A signed int64 varint (two's complement for negatives). */
  int64(): number {
    const v = this.varint();
    return v >= 2 ** 63 ? v - 2 ** 64 : v;
  }
  fixed64(): number {
    const lo = this.fixed32();
    const hi = this.fixed32();
    return hi * 4294967296 + lo;
  }
  /** A fixed64 time in nanoseconds, as milliseconds to the microsecond (exact: no float rounding on the way). */
  nanosAsMs(): number {
    const lo = BigInt(this.fixed32());
    const hi = BigInt(this.fixed32());
    return Number(((hi << 32n) | lo) / 1000n) / 1000;
  }
  fixed32(): number {
    const b = this.buf;
    const p = this.pos;
    this.pos += 4;
    if (this.pos > this.end) throw new Error('Truncated');
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) + b[p + 3] * 16777216;
  }
  double(): number {
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0, true);
    this.pos += 8;
    return v;
  }
  bytes(): Uint8Array {
    const n = this.varint();
    const start = this.pos;
    this.pos += n;
    if (this.pos > this.end) throw new Error('Truncated');
    return this.buf.subarray(start, this.pos);
  }
  string(): string { return utf8.decode(this.bytes()); }
  /** A nested message: a reader over its bytes. */
  sub(): Reader { const b = this.bytes(); return new Reader(b); }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`Unsupported wire type ${wire}`);
  }
  /** Each field: number and wire type. */
  *fields(): Generator<[number, number]> {
    while (this.more) {
      const tag = this.varint();
      yield [Math.floor(tag / 8), tag & 7];
    }
  }
}
const utf8 = new TextDecoder();
export const hex = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');

export function pbAnyValue(r: Reader): unknown {
  let v: unknown = null;
  for (const [f, w] of r.fields()) {
    if (f === 1 && w === 2) v = r.string();
    else if (f === 2 && w === 0) v = r.varint() !== 0;
    else if (f === 3 && w === 0) v = r.int64();
    else if (f === 4 && w === 1) v = r.double();
    else if (f === 5 && w === 2) { const a = r.sub(); const out: unknown[] = []; for (const [g, x] of a.fields()) { if (g === 1 && x === 2) out.push(pbAnyValue(a.sub())); else a.skip(x); } v = out; }
    else if (f === 6 && w === 2) { const a = r.sub(); const out: Attrs = {}; for (const [g, x] of a.fields()) { if (g === 1 && x === 2) pbKeyValue(a.sub(), out); else a.skip(x); } v = out; }
    else if (f === 7 && w === 2) v = hex(r.bytes());
    else r.skip(w);
  }
  return v;
}
export function pbKeyValue(r: Reader, into: Attrs): void {
  let key = '';
  let value: unknown = null;
  for (const [f, w] of r.fields()) {
    if (f === 1 && w === 2) key = r.string();
    else if (f === 2 && w === 2) value = pbAnyValue(r.sub());
    else r.skip(w);
  }
  if (key) into[key] = value;
}

function pbSpan(r: Reader, scope: string): OtelSpan {
  const s: OtelSpan = { traceId: '', spanId: '', parentId: null, name: '', kind: 0, start: 0, end: 0, attrs: {}, status: 0, statusMessage: '', events: [], scope };
  for (const [f, w] of r.fields()) {
    if (f === 1 && w === 2) s.traceId = hex(r.bytes());
    else if (f === 2 && w === 2) s.spanId = hex(r.bytes());
    else if (f === 4 && w === 2) { const p = hex(r.bytes()); s.parentId = p && !/^0+$/.test(p) ? p : null; }
    else if (f === 5 && w === 2) s.name = r.string();
    else if (f === 6 && w === 0) s.kind = r.varint();
    else if (f === 7 && w === 1) s.start = r.nanosAsMs();
    else if (f === 8 && w === 1) s.end = r.nanosAsMs();
    else if (f === 9 && w === 2) pbKeyValue(r.sub(), s.attrs);
    else if (f === 11 && w === 2) {
      const e = r.sub();
      const ev = { name: '', time: 0, attrs: {} as Attrs };
      for (const [g, x] of e.fields()) {
        if (g === 1 && x === 1) ev.time = e.nanosAsMs();
        else if (g === 2 && x === 2) ev.name = e.string();
        else if (g === 3 && x === 2) pbKeyValue(e.sub(), ev.attrs);
        else e.skip(x);
      }
      s.events.push(ev);
    } else if (f === 15 && w === 2) {
      const st = r.sub();
      for (const [g, x] of st.fields()) {
        if (g === 2 && x === 2) s.statusMessage = st.string();
        else if (g === 3 && x === 0) s.status = st.varint();
        else st.skip(x);
      }
    } else r.skip(w);
  }
  return s;
}

/** ExportTraceServiceRequest, protobuf. */
export function decodeProtobuf(buf: Uint8Array): OtelResource[] {
  const out: OtelResource[] = [];
  const r = new Reader(buf);
  for (const [f, w] of r.fields()) {
    if (f !== 1 || w !== 2) { r.skip(w); continue; }
    const rs = r.sub();
    const res: OtelResource = { attrs: {}, spans: [], scopes: [] };
    for (const [g, x] of rs.fields()) {
      if (g === 1 && x === 2) {
        const re = rs.sub();
        for (const [h, y] of re.fields()) { if (h === 1 && y === 2) pbKeyValue(re.sub(), res.attrs); else re.skip(y); }
      } else if (g === 2 && x === 2) {
        const ss = rs.sub();
        let scope = '';
        const spans: Reader[] = [];
        for (const [h, y] of ss.fields()) {
          if (h === 1 && y === 2) { const sc = ss.sub(); for (const [k, z] of sc.fields()) { if (k === 1 && z === 2) scope = sc.string(); else sc.skip(z); } }
          else if (h === 2 && y === 2) spans.push(ss.sub());
          else ss.skip(y);
        }
        if (scope) res.scopes.push(scope);
        for (const sp of spans) res.spans.push(pbSpan(sp, scope));
      } else rs.skip(x);
    }
    out.push(res);
  }
  return out;
}

// ---------------------------------------------------------------- JSON

export type J = Record<string, any>;
/** OTLP/JSON ids are hex; tolerate base64 (some older exporters). */
export const jsonId = (v: unknown): string => {
  if (typeof v !== 'string' || !v) return '';
  if (/^[0-9a-f]+$/i.test(v) && (v.length === 32 || v.length === 16)) return v.toLowerCase();
  try { return Buffer.from(v, 'base64').toString('hex'); } catch { return ''; }
};
export const jsonNum = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : 0);
/** A nanosecond time (a string in OTLP/JSON) as milliseconds to the microsecond. */
export const jsonNanos = (v: unknown): number => {
  try { return Number(BigInt(typeof v === 'number' ? Math.round(v) : String(v ?? 0)) / 1000n) / 1000; } catch { return jsonNum(v) / 1e6; }
};
export function jsonAny(v: J | undefined): unknown {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('boolValue' in v) return Boolean(v.boolValue);
  if ('intValue' in v) return jsonNum(v.intValue);
  if ('doubleValue' in v) return jsonNum(v.doubleValue);
  if ('arrayValue' in v) return ((v.arrayValue?.values ?? []) as J[]).map(jsonAny);
  if ('kvlistValue' in v) return jsonAttrs(v.kvlistValue?.values);
  if ('bytesValue' in v) return Buffer.from(String(v.bytesValue), 'base64').toString('hex');
  return null;
}
export function jsonAttrs(list: unknown): Attrs {
  const out: Attrs = {};
  if (Array.isArray(list)) for (const kv of list as J[]) if (kv && typeof kv.key === 'string') out[kv.key] = jsonAny(kv.value);
  return out;
}
/** ExportTraceServiceRequest, JSON. */
export function decodeJson(body: J): OtelResource[] {
  const out: OtelResource[] = [];
  for (const rs of (Array.isArray(body?.resourceSpans) ? body.resourceSpans : []) as J[]) {
    const res: OtelResource = { attrs: jsonAttrs(rs?.resource?.attributes), spans: [], scopes: [] };
    for (const ss of (Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : []) as J[]) {
      const scope = typeof ss?.scope?.name === 'string' ? ss.scope.name : '';
      if (scope) res.scopes.push(scope);
      for (const sp of (Array.isArray(ss?.spans) ? ss.spans : []) as J[]) {
        const parent = jsonId(sp.parentSpanId);
        res.spans.push({
          traceId: jsonId(sp.traceId), spanId: jsonId(sp.spanId), parentId: parent && !/^0+$/.test(parent) ? parent : null,
          name: String(sp.name ?? ''), kind: typeof sp.kind === 'string' ? KIND_NAMES[sp.kind] ?? 0 : jsonNum(sp.kind),
          start: jsonNanos(sp.startTimeUnixNano), end: jsonNanos(sp.endTimeUnixNano), attrs: jsonAttrs(sp.attributes),
          status: typeof sp.status?.code === 'string' ? STATUS_NAMES[sp.status.code] ?? 0 : jsonNum(sp.status?.code), statusMessage: String(sp.status?.message ?? ''),
          events: ((Array.isArray(sp.events) ? sp.events : []) as J[]).map((e) => ({ name: String(e.name ?? ''), time: jsonNanos(e.timeUnixNano), attrs: jsonAttrs(e.attributes) })),
          scope,
        });
      }
    }
    out.push(res);
  }
  return out;
}
const KIND_NAMES: Record<string, number> = { SPAN_KIND_UNSPECIFIED: 0, SPAN_KIND_INTERNAL: 1, SPAN_KIND_SERVER: 2, SPAN_KIND_CLIENT: 3, SPAN_KIND_PRODUCER: 4, SPAN_KIND_CONSUMER: 5 };
const STATUS_NAMES: Record<string, number> = { STATUS_CODE_UNSET: 0, STATUS_CODE_OK: 1, STATUS_CODE_ERROR: 2 };

// ---------------------------------------------------------------- spans to executions

const KIND_LABELS: Record<number, string> = { 0: 'unspecified', 1: 'internal', 2: 'server', 3: 'client', 4: 'producer', 5: 'consumer' };
const SERVER = 2;
const CLIENT = 3;
const CONSUMER = 5;
const isEntry = (s: OtelSpan) => s.kind === SERVER || s.kind === CONSUMER;
export const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null);
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
export const first = (a: Attrs, ...keys: string[]): unknown => { for (const k of keys) if (a[k] != null && a[k] !== '') return a[k]; return undefined; };

/** Framework names from instrumentation scope names, across languages. */
export function frameworksOf(scopes: string[]): string[] {
  const out = new Set<string>();
  for (const raw of scopes) {
    const s = raw.toLowerCase();
    const m = /instrumentation[-._/]([a-z0-9_]+)/.exec(s);
    const name = s === 'next.js' || s.startsWith('next.js') ? 'nextjs'
      : s.startsWith('microsoft.aspnetcore') ? 'aspnetcore'
      : s.startsWith('system.net.http') ? null
      : m ? m[1].replace(/_/g, '-') : null;
    if (name && WEB_FRAMEWORKS.has(name)) out.add(name);
  }
  return [...out].sort();
}
const WEB_FRAMEWORKS = new Set(['express', 'fastify', 'koa', 'hapi', 'nestjs-core', 'nextjs', 'fastapi', 'flask', 'django', 'starlette', 'falcon', 'tornado', 'aiohttp-server',
  'aspnetcore', 'spring-webmvc', 'spring-webflux', 'gin', 'echo', 'rails', 'sinatra', 'laravel', 'celery', 'graphql']);

/** Stack frames from a stack trace in Node, Python, .NET or Java format. */
export function framesOf(stack: string): StackFrame[] {
  const frames: StackFrame[] = [];
  const lines = stack.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let fn = '';
    let file = '';
    let ln = 0;
    let col = 0;
    let m: RegExpExecArray | null;
    if ((m = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line))) { fn = m[1] || '<anonymous>'; file = m[2]; ln = Number(m[3]); col = Number(m[4]); } // Node
    else if ((m = /^\s*File "(.+?)", line (\d+), in (.+)$/.exec(line))) { file = m[1]; ln = Number(m[2]); fn = m[3]; } // Python
    else if ((m = /^\s*at (.+?)\(.*?\)(?: in (.+?):line (\d+))?\s*$/.exec(line))) { fn = m[1]; file = m[2] || ''; ln = Number(m[3] || 0); } // .NET
    else if ((m = /^\s*at ([\w$.<>]+)\((.+?)(?::(\d+))?\)$/.exec(line))) { fn = m[1]; file = m[2]; ln = Number(m[3] || 0); } // Java
    else continue;
    file = file.replace(/^file:\/\//, '');
    const lib = /node_modules|site-packages|dist-packages|^node:|^internal\/|^<frozen|\/lib\/python\d|^System\.|^Microsoft\.|^java\.|^jdk\.|^sun\./.test(file) || /^(System|Microsoft|java|jdk|sun)\./.test(fn);
    frames.push({ fn, file, rel: file.split(/[\\/]/).filter(Boolean).slice(-3).join('/'), line: ln, col, inApp: !!file && !lib });
  }
  // Python prints the innermost call last; the others first.
  return /^\s*File "/m.test(stack) ? frames.reverse() : frames;
}

function fingerprintOf(cls: string, message: string, frames: StackFrame[]): string {
  const app = frames.filter((f) => f.inApp).slice(0, 3).map((f) => `${f.rel}:${f.fn}`);
  const basis = app.length
    ? `${cls}|${app.join('|')}`
    : `${cls}|${message.replace(/\d+/g, '#').replace(/[0-9a-f]{8,}/gi, '#').slice(0, 200)}|${frames.slice(0, 2).map((f) => f.fn).join('|')}`;
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 16);
}

/** A gRPC span's service, method and status code (rpc.* attributes; the span name is service/method too). */
function grpcOf(s: OtelSpan): { service: string; method: string; path: string; code: number } {
  const a = s.attrs;
  const [ns, nm] = s.name.includes('/') ? s.name.split('/') : [s.name, ''];
  const service = str(a['rpc.service']) ?? ns ?? '';
  const method = str(a['rpc.method']) ?? nm ?? '';
  const raw = num(first(a, 'rpc.grpc.status_code'));
  const code = raw != null && raw >= 0 && raw <= 16 ? raw : s.status === 2 ? 2 : 0;
  return { service, method, path: `/${service}/${method}`, code };
}

/** The HTTP status a gRPC code corresponds to (gRPC's own gateway mapping). */
function grpcHttpStatus(code: number): number {
  return [200, 499, 500, 400, 504, 404, 409, 403, 429, 400, 409, 400, 501, 500, 503, 500, 401][code] ?? 500;
}

/** The message of a span's recorded exception (SqlClient records the SqlException as an event). */
const exceptionMessage = (s: OtelSpan): string | null => {
  const ev = s.events.find((e) => e.name === 'exception');
  return ev ? str(ev.attrs['exception.message']) : null;
};

/** Our system names for OpenTelemetry's (microsoft.sql_server is mssql). */
/** Key-value stores and caches named by operation and map/bucket rather than by a statement (0.25.3). */
const KV_SYSTEMS = new Set(['hazelcast', 'memcached', 'aerospike', 'couchbase', 'ignite', 'geode', 'infinispan', 'coherence', 'valkey', 'dragonfly']);
const dbSystem = (system: string) => (system === 'microsoft.sql_server' || system === 'sqlserver' ? 'mssql' : system);

/**
 * A wait for a pooled connection, as an app reports it (0.21.4): a span named "connection wait" or with
 * obzerver.span.kind = pool, from .NET a DbConnectionInterceptor timing Open(). Its database is db.system(.name);
 * the pool's size db.client.connection.pool.max (or obzerver.pool.size); how many waited ahead obzerver.pool.waiting.
 */
export const isPoolWait = (s: OtelSpan) => str(s.attrs['obzerver.span.kind']) === 'pool' || /^connection wait\b/i.test(s.name);

/** A pool that ran out: SqlClient's "Timeout expired… obtaining a connection from the pool", Npgsql's exhausted pool. */
export function poolTimeout(message: string | null): string | null {
  if (!message) return null;
  if (/obtaining a connection from the pool/i.test(message)) return 'mssql';
  if (/connection pool has been exhausted/i.test(message)) return 'postgres';
  return null;
}

/** What kind of Obzerver span an OpenTelemetry span is, and the attributes the dashboard reads. */
/** OpenTelemetry's gen_ai message shapes (gen_ai.input.messages, parts) as ours: role, text, tool calls. */
function genAiMessages(v: unknown): Array<{ role: string; content: string; toolCalls?: Array<{ name: string; args: string }> }> | null {
  let list = v;
  if (typeof v === 'string') { try { list = JSON.parse(v); } catch { return [{ role: 'user', content: v }]; } }
  if (!Array.isArray(list)) return null;
  return list.map((m: Record<string, unknown>) => {
    const parts = Array.isArray(m.parts) ? m.parts as Array<Record<string, unknown>> : [];
    const text = parts.length ? parts.filter((p) => p.type === 'text' || p.type === 'tool_call_response').map((p) => (typeof p.content === 'string' ? p.content : JSON.stringify(p.response ?? p.content ?? ''))).join('\n')
      : typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    const calls = parts.filter((p) => p.type === 'tool_call').map((p) => ({ name: String(p.name ?? ''), args: typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments ?? {}) }));
    const role = String(m.role ?? 'user');
    return { role: parts.some((p) => p.type === 'tool_call_response') ? 'tool' : role, content: text, ...(calls.length ? { toolCalls: calls } : {}) };
  });
}

/** An LLM call reported with OpenTelemetry's gen_ai attributes (Python, .NET, Java… instrumentation): an llm span. */
function genAiOf(s: OtelSpan): { kind: SpanKind; name: string; attrs: Attrs } | null {
  const a = s.attrs;
  const op = str(a['gen_ai.operation.name']);
  const provider = str(first(a, 'gen_ai.provider.name', 'gen_ai.system'));
  if (!op && !provider) return null;
  if (op && !['chat', 'text_completion', 'embeddings', 'generate_content', 'completion'].includes(op)) return null;
  const model = str(first(a, 'gen_ai.request.model', 'gen_ai.response.model'));
  const reasons = a['gen_ai.response.finish_reasons'];
  const sys = first(a, 'gen_ai.system_instructions');
  const input = genAiMessages(first(a, 'gen_ai.input.messages', 'gen_ai.prompt'));
  const output = genAiMessages(first(a, 'gen_ai.output.messages', 'gen_ai.completion'));
  const messages = input ? [...(sys ? [{ role: 'system', content: typeof sys === 'string' ? sys : JSON.stringify(sys) }] : []), ...input] : null;
  const out = output?.[output.length - 1] ?? null;
  const settings = Object.fromEntries(Object.entries({ temperature: num(a['gen_ai.request.temperature']), maxTokens: num(a['gen_ai.request.max_tokens']), topP: num(a['gen_ai.request.top_p']) }).filter(([, x]) => x != null));
  const prov = (provider ?? 'unknown').replace(/^az\.ai\.openai$|^azure\.ai\.openai$/, 'azure-openai').replace(/^gcp\.(gemini|vertex_ai|gen_ai)$/, 'google').replace(/^aws\.bedrock$/, 'bedrock');
  const opName = op === 'embeddings' ? 'embeddings' : 'chat';
  return { kind: 'llm', name: `${opName} ${model ?? prov}`, attrs: {
    provider: prov, model, responseModel: str(a['gen_ai.response.model']), api: op === 'embeddings' ? 'embeddings' : 'chat', stream: false,
    inputTokens: num(first(a, 'gen_ai.usage.input_tokens', 'gen_ai.usage.prompt_tokens')), outputTokens: num(first(a, 'gen_ai.usage.output_tokens', 'gen_ai.usage.completion_tokens')),
    cacheReadTokens: num(first(a, 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.cache_read_input_tokens')), cacheWriteTokens: num(first(a, 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_creation_input_tokens')),
    reasoningTokens: num(a['gen_ai.usage.reasoning_tokens']), finishReason: Array.isArray(reasons) ? str(reasons[0]) : str(reasons),
    toolCalls: out?.toolCalls?.length ?? 0, ttftMs: num(first(a, 'gen_ai.response.time_to_first_chunk', 'gen_ai.server.time_to_first_token')), settings,
    ...(messages ? { messages } : {}), ...(out ? { output: out } : {}),
  } };
}

function spanOf(s: OtelSpan): { kind: SpanKind; name: string; attrs: Attrs } {
  const a = s.attrs;
  const g = genAiOf(s);
  if (g) return g;
  const system = str(first(a, 'db.system.name', 'db.system'));
  if (isPoolWait(s)) {
    const sys = system ? dbSystem(system) : 'db';
    const reason = str(a['obzerver.pool.reason']);
    return { kind: 'pool', name: `connection wait (${sys})`, attrs: {
      system: sys, size: num(first(a, 'db.client.connection.pool.max', 'obzerver.pool.size')) ?? undefined,
      waiting: num(a['obzerver.pool.waiting']) ?? undefined, reason: reason === 'queued' || reason === 'connecting' ? reason : undefined,
      pool: str(a['db.client.connection.pool.name']) ?? undefined,
    } };
  }
  if (system) {
    const statement = str(first(a, 'db.query.text', 'db.statement'));
    const table = str(first(a, 'db.collection.name', 'db.sql.table', 'db.mongodb.collection'));
    // MongoDB: named by command and collection, as the SDK names them (find orders).
    const op = str(first(a, 'db.operation.name', 'db.operation'));
    if (system === 'mongodb') {
      return { kind: 'db', name: op ? `${op}${table ? ` ${table}` : ''}` : s.name, attrs: { system, statement: statement ?? (op ? `${table ?? '?'}.${op}()` : undefined), table } };
    }
    // 0.25.3: a cache read says whether it found its key (cache.hit, or db.response.hit), for the hit ratio on Queries.
    const hitRaw = first(a, 'cache.hit', 'db.response.hit', 'obzerver.cache.hit');
    const hit = typeof hitRaw === 'boolean' ? hitRaw : hitRaw === 'true' ? true : hitRaw === 'false' ? false : undefined;
    if (system === 'redis') return { kind: 'db', name: statement ? `redis ${statement.split(' ')[0].toUpperCase()}` : s.name, attrs: { system, statement: statement?.split(' ')[0].toUpperCase(), table, ...(hit !== undefined ? { hit } : {}) } };
    // 0.25.3: Hazelcast (and other key-value caches): named by operation and map, like Redis by command; the key is never kept.
    if (KV_SYSTEMS.has(system)) {
      const operation = (op ?? s.name.split(' ')[0] ?? 'call').toUpperCase();
      const map = table ?? null;
      return { kind: 'db', name: `${system} ${operation}${map ? ` ${map}` : ''}`, attrs: { system, statement: `${operation}${map ? ` ${map}` : ''}`, table: map ?? undefined, ...(hit !== undefined ? { hit } : {}) } };
    }
    // SQL: values taken out, named like the Node SDK names queries (SELECT orders).
    const shape = statement ? sqlShape(statement, system) : null;
    const sqlSystem = dbSystem(system);
    // 0.22.0: the SQL Server session a statement ran on (SqlConnection.ServerProcessId in .NET), for the SQL Server collector.
    const spid = sqlSystem === 'mssql' ? num(first(a, 'obzerver.mssql.session_id', 'db.mssql.session_id')) : null;
    return { kind: 'db', name: shape ? sqlName(shape) : s.name, attrs: { system: sqlSystem, statement: shape ?? undefined, table,
      ...(num(a['db.response.returned_rows']) != null ? { rows: num(a['db.response.returned_rows']) } : {}), ...(spid != null ? { spid } : {}) } };
  }
  if (s.kind === CLIENT && str(a['rpc.system']) === 'grpc') {
    const g = grpcOf(s);
    const host = [str(first(a, 'server.address', 'net.peer.name')), num(first(a, 'server.port', 'net.peer.port'))].filter((x) => x != null).join(':') || 'grpc';
    return { kind: 'http', name: `GRPC ${host}`, attrs: { method: 'GRPC', url: g.path, host, status: grpcHttpStatus(g.code), rpcCode: g.code } };
  }
  const method = str(first(a, 'http.request.method', 'http.method'));
  const url = str(first(a, 'url.full', 'http.url'));
  if (s.kind === CLIENT && (method || url)) {
    let host = str(first(a, 'server.address', 'net.peer.name', 'http.host'));
    if (!host && url) { try { host = new URL(url).host; } catch { /* not a URL */ } }
    return { kind: 'http', name: `${method ?? 'GET'} ${host ?? s.name}`, attrs: { method, url, host, status: num(first(a, 'http.response.status_code', 'http.status_code')) } };
  }
  if (a['graphql.operation.name'] != null || a['graphql.operation.type'] != null) return { kind: 'graphql', name: s.name, attrs: {} };
  return { kind: 'function', name: s.name, attrs: {} };
}

interface Built { trace: WireTrace; errors: WireError[] }
const isPlumbing = (s: OtelSpan) => s.kind === 1 && s.attrs['asgi.event.type'] != null;
/** Milliseconds to the microsecond. */
const us = (ms: number) => Math.round(ms * 1000) / 1000;

/** One execution from its entry span and the spans under it (stopping at the next entry span). */
function buildExecution(entry: OtelSpan, byParent: Map<string, OtelSpan[]>, used: Set<OtelSpan>, version: string | null): Built {
  const a = entry.attrs;
  const job = entry.kind === CONSUMER;
  // A gRPC server span: named GRPC package.Service/Method, its status the HTTP equivalent of the gRPC code.
  const rpc = !job && str(a['rpc.system']) === 'grpc' ? grpcOf(entry) : null;
  const method = job ? null : rpc ? 'GRPC' : str(first(a, 'http.request.method', 'http.method'))?.toUpperCase() ?? null;
  const route = rpc ? rpc.path : str(first(a, 'http.route', 'next.route'));
  const urlPath = (() => {
    const p = str(first(a, 'url.path', 'http.target'));
    if (p) return p.split('?')[0];
    const u = str(first(a, 'url.full', 'http.url'));
    if (u) { try { return new URL(u).pathname; } catch { /* not a URL */ } }
    return null;
  })();
  const status = job ? null : rpc ? grpcHttpStatus(rpc.code) : num(first(a, 'http.response.status_code', 'http.status_code'));
  const name = rpc ? `GRPC ${rpc.path.slice(1)}` : !job && method ? `${method} ${route ?? urlPath ?? '/'}` : entry.name;

  // Spans under the entry: the entry is the root (as the Node SDK sends it), its descendants below.
  const spans: WireSpan[] = [];
  const all: OtelSpan[] = [entry];
  // Framework plumbing that says nothing about the app's code (ASGI's per-message send/receive spans) is left
  // out; anything under it is kept, under the nearest span that stays.
  const lift = new Map<OtelSpan, string>();
  const walk = (parent: OtelSpan, keptParent: string) => {
    for (const c of byParent.get(parent.spanId) ?? []) {
      if (isEntry(c) || used.has(c)) continue;
      used.add(c);
      if (isPlumbing(c)) { walk(c, keptParent); continue; }
      if (c.parentId !== keptParent) lift.set(c, keptParent);
      all.push(c);
      walk(c, c.spanId);
    }
  };
  walk(entry, entry.spanId);
  const t0 = entry.start;
  const childrenOf = new Map<string, OtelSpan[]>();
  const parentOf = (s: OtelSpan) => lift.get(s) ?? s.parentId;
  for (const s of all) { const p = parentOf(s); if (s !== entry && p) { const l = childrenOf.get(p) ?? []; l.push(s); childrenOf.set(p, l); } }
  const selfOf = (s: OtelSpan) => {
    // Duration minus the union of the children's intervals, clipped to the span.
    const iv = (childrenOf.get(s.spanId) ?? []).map((c) => [Math.max(c.start, s.start), Math.min(c.end, s.end)]).filter(([x, y]) => y > x).sort((p, q) => p[0] - q[0]);
    let covered = 0;
    let cur: number[] | null = null;
    for (const v of iv) {
      if (cur && v[0] <= cur[1]) cur[1] = Math.max(cur[1], v[1]);
      else { if (cur) covered += cur[1] - cur[0]; cur = [...v]; }
    }
    if (cur) covered += cur[1] - cur[0];
    return Math.max(0, s.end - s.start - covered);
  };
  for (const s of all) {
    const isRoot = s === entry;
    const m = isRoot ? { kind: (job ? 'job' : 'request') as SpanKind, name, attrs: {} } : spanOf(s);
    // An Open() that found a free connection waited for nothing: left out, as the SDK leaves out waits under 1 ms.
    if (m.kind === 'pool' && s.status !== 2 && s.end - s.start < 1) continue;
    spans.push({
      id: s.spanId, parentId: isRoot ? null : parentOf(s), name: m.name, kind: m.kind,
      start: us(Math.max(0, s.start - t0)), duration: us(Math.max(0, s.end - s.start)), self: us(selfOf(s)), count: 1,
      ...(Object.keys(m.attrs).length ? { attrs: m.attrs } : {}),
      ...(s.status === 2 ? { error: s.statusMessage || exceptionMessage(s) || mssqlErrorText(first(s.attrs, 'db.response.status_code', 'db.mssql.error_number')) || 'error' } : {}),
    });
  }

  // A pool that ran out shows as its exception (SqlClient's "Timeout expired… from the pool"): a failed wait from
  // where the span began to the exception, unless the app reported its waits itself (that wait is already failed).
  if (!spans.some((x) => x.kind === 'pool' && x.error)) {
    for (const s of all) {
      const ev = s.events.find((e) => e.name === 'exception' && poolTimeout(str(e.attrs['exception.message'])));
      if (!ev) continue;
      const sys = poolTimeout(str(ev.attrs['exception.message']))!;
      const end = Math.min(Math.max(ev.time || s.end, s.start), s.end);
      spans.push({ id: `${s.spanId}p`, parentId: s.spanId, name: `connection wait (${sys})`, kind: 'pool', start: us(Math.max(0, s.start - t0)), duration: us(end - s.start), self: us(end - s.start), count: 1,
        attrs: { system: sys, reason: 'queued' }, error: (str(ev.attrs['exception.message']) ?? 'pool timeout').slice(0, 300) });
      break;
    }
  }
  const failed = job ? entry.status === 2 : (status != null ? status >= 500 : entry.status === 2);
  const userId = str(first(a, 'enduser.id', 'user.id'));
  // The tenant can be set on whichever span was active when the app knew it (often a middleware's).
  const tenantId = str(first(a, 'tenant.id', 'enduser.tenant')) ?? (() => { for (const x of all) { const v = str(first(x.attrs, 'tenant.id', 'enduser.tenant')); if (v) return v; } return null; })();
  const errors: WireError[] = [];
  for (const s of all) {
    for (const e of s.events) {
      if (e.name !== 'exception') continue;
      const cls = str(e.attrs['exception.type']) ?? 'Error';
      const message = str(e.attrs['exception.message']) ?? '';
      const stack = str(e.attrs['exception.stacktrace']) ?? '';
      const frames = framesOf(stack);
      errors.push({
        ts: e.time || s.end, class: cls.split('.').pop() || cls, message, stack, frames, fingerprint: fingerprintOf(cls, message, frames),
        status, handled: !failed, code: null, httpStatus: status, traceId: entry.traceId, operation: name, kind: job ? 'job' : 'http', userId, tenantId, version,
      });
    }
  }
  const main = failed ? errors[errors.length - 1] : undefined;
  // 0.33.1: what the attack rules need (attacks.ts); neither is stored with the request.
  const queryText = str(a['url.query']) ?? str(first(a, 'http.target', 'url.full', 'http.url'))?.split('?')[1] ?? null;
  const security = job || rpc ? undefined : { client: str(first(a, 'client.address', 'http.client_ip')), query: queryText?.replace(/^\?/, '').slice(0, 8000) ?? null } as WireTrace['security'];
  const trace: WireTrace = {
    ...(security ? { security } : {}),
    traceId: entry.traceId, spanId: entry.spanId, parentSpanId: entry.parentId, kind: job ? 'job' : 'http', name,
    method, route: route ?? urlPath, path: urlPath, status, ts: entry.start, duration: us(Math.max(0, entry.end - entry.start)), userId, tenantId, failed,
    errorClass: main?.class ?? (failed && entry.statusMessage ? 'Error' : null), fingerprint: main?.fingerprint ?? null, errorMessage: main?.message ?? (failed ? entry.statusMessage || null : null),
    queue: job ? str(first(a, 'messaging.destination.name')) : null, queueWait: null, attempt: null, sampled: true, spans,
    tags: { otel: entry.scope || true },
    ...(rpc ? { rpc: { system: 'grpc' as const, service: rpc.service, method: rpc.method, type: 'unary' as const, code: rpc.code } } : {}),
  };
  if (rpc) trace.path = rpc.path;
  return { trace, errors };
}

// ---------------------------------------------------------------- the per-project converter

const MAX_PENDING = 100_000;
/** How long a trace's spans wait for the request they belong to. */
const PENDING_MS = 60_000;
/**
 * How long a request's span waits for the rest of its spans before its execution is written. Exporters send
 * spans as they end, often several requests in flight at once, so a child can arrive just after its parent.
 */
export const GRACE_MS = 2000;

interface Bucket { at: number; ready: number | null; spans: OtelSpan[]; res: Attrs; scopes: string[] }

/**
 * Turns OTLP exports into ingest payloads. Spans are kept by trace; a trace with a request (SERVER or CONSUMER
 * span) is written GRACE_MS after that span came, with every span under it by then. Spans with no request yet
 * wait up to PENDING_MS, then are dropped (counted).
 */
export class OtlpConverter {
  private traces = new Map<string, Bucket>();
  private count = 0;
  /** Spans dropped: their request never came, or the buffer was full. */
  dropped = 0;
  /** The names of the last few dropped spans, to see what is missing its request. */
  lastDropped: string[] = [];
  private drop(spans: OtelSpan[]): void {
    this.dropped += spans.length;
    for (const s of spans.slice(-5)) this.lastDropped.push(`${s.name} (${KIND_LABELS[s.kind] ?? s.kind})`);
    if (this.lastDropped.length > 10) this.lastDropped.splice(0, this.lastDropped.length - 10);
  }

  add(resources: OtelResource[], now = Date.now()): void {
    for (const res of resources) {
      for (const s of res.spans) {
        if (!s.traceId || !s.spanId) continue;
        if (this.count >= MAX_PENDING) { this.drop([s]); continue; }
        // One bucket per trace and app: the same trace id can cross several services.
        const key = `${s.traceId}\u0000${str(res.attrs['service.name']) ?? ''}`;
        let b = this.traces.get(key);
        if (!b) this.traces.set(key, (b = { at: now, ready: null, spans: [], res: res.attrs, scopes: [] }));
        b.spans.push(s);
        this.count++;
        if (s.scope && !b.scopes.includes(s.scope)) b.scopes.push(s.scope);
        if (isEntry(s) && b.ready == null) b.ready = now + GRACE_MS;
      }
    }
  }

  /** Payloads for the traces whose wait is over (all of them with `all`, when the server stops). */
  take(now = Date.now(), all = false): IngestPayload[] {
    const byService = new Map<string, { res: Attrs; scopes: Set<string>; traces: WireTrace[]; errors: WireError[] }>();
    for (const [key, b] of this.traces) {
      if (b.ready == null || (!all && b.ready > now)) {
        if (now - b.at > PENDING_MS || all) { this.traces.delete(key); this.count -= b.spans.length; this.drop(b.spans); }
        continue;
      }
      this.traces.delete(key);
      this.count -= b.spans.length;
      const byParent = new Map<string, OtelSpan[]>();
      for (const s of b.spans) if (s.parentId) { const l = byParent.get(s.parentId) ?? []; l.push(s); byParent.set(s.parentId, l); }
      const used = new Set<OtelSpan>();
      const svc = str(b.res['service.name']) ?? 'unknown_service';
      let out = byService.get(svc);
      if (!out) byService.set(svc, (out = { res: b.res, scopes: new Set(), traces: [], errors: [] }));
      for (const sc of b.scopes) out.scopes.add(sc);
      for (const e of b.spans.filter(isEntry)) {
        used.add(e);
        const x = buildExecution(e, byParent, used, str(b.res['service.version']));
        out.traces.push(x.trace);
        out.errors.push(...x.errors);
      }
      // Spans under no request of this trace: dropped (their request was written before they came).
      this.drop(b.spans.filter((s) => !used.has(s)));
    }
    const payloads: IngestPayload[] = [];
    for (const [id, x] of byService) {
      payloads.push({ ...appOf(id, x.res, [...x.scopes]), sentAt: now, traces: x.traces, errors: x.errors });
    }
    return payloads;
  }

  /** Spans waiting (for their request, or for the grace period to end). */
  get waiting(): number { return this.count; }
}

/** The app a resource describes: its SDK, name, version, instance, environment, runtime and frameworks. */
export function appOf(id: string, r: Attrs, scopes: string[]): Pick<IngestPayload, 'sdk' | 'service'> {
  // Some setups (@vercel/otel) leave out telemetry.sdk.*: the runtime says the language then.
  const lang = str(r['telemetry.sdk.language']) ?? str(r['process.runtime.name']);
  const runtime = [str(r['process.runtime.name']), str(r['process.runtime.version'])].filter(Boolean).join(' ');
  return {
    sdk: { name: lang ? `opentelemetry-${lang}` : 'opentelemetry', version: str(r['telemetry.sdk.version']) ?? '' },
    service: {
      id, version: str(r['service.version']),
      instance: str(first(r, 'service.instance.id', 'host.name', 'host.id')) ?? 'otlp',
      environment: str(first(r, 'deployment.environment.name', 'deployment.environment')) ?? undefined,
      node: runtime || undefined, host: str(r['host.name']) ?? undefined, pid: num(r['process.pid']) ?? undefined,
      frameworks: frameworksOf(scopes),
    },
  };
}
/** The app's name: service.name, as the trace path reads it. */
export const serviceNameOf = (r: Attrs): string => str(r['service.name']) ?? 'unknown_service';

// ---------------------------------------------------------------- responses

/** ExportTrace/Metrics/LogsServiceResponse with a partial-success message (field 1, its error_message = 2). */
export function partialSuccess(message: string, protobuf: boolean): Buffer | { partialSuccess: { errorMessage: string } } {
  if (!protobuf) return { partialSuccess: { errorMessage: message } };
  const msg = Buffer.from(message, 'utf8');
  const inner = Buffer.concat([Buffer.from([0x12]), varintBytes(msg.length), msg]);
  return Buffer.concat([Buffer.from([0x0a]), varintBytes(inner.length), inner]);
}
function varintBytes(n: number): Buffer {
  const out: number[] = [];
  while (n > 127) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}
