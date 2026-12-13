// OpenTelemetry logs and metrics in (OTLP/HTTP, protobuf or JSON), Obzerver logs, runtime samples and custom
// metrics out. Traces are in otlp.ts.
//
// Logs: each record keeps its trace and span ids, so it shows on its request's timeline. The level comes from the
// severity number (or text), the logger from the instrumentation scope (.NET's ILogger category), and a message
// template's {Placeholders} are filled from the record's attributes when the body is the bare template.
//
// Metrics: the runtime metrics of .NET (System.Runtime, and the older OpenTelemetry.Instrumentation.Runtime and
// .Process names) become runtime samples for the Runtime page: CPU, working set, GC heap, GC count and pause time,
// thread pool queue and threads. Metrics the app defines (System.Diagnostics.Metrics, or any language's meters)
// become custom metrics: counters, gauges (an UpDownCounter is an additive gauge) and histograms as summaries.
// Metrics that repeat what traces already say (http.*, kestrel.*, aspnetcore.*, db.client.*, rpc.*) are skipped.
// Cumulative series are turned into per-interval values with the previous export's value, kept here per series.
import type { IngestPayload, WireLog, WireMetric, WireRuntime } from '@obzerver/node/protocol';
import { Reader, pbAnyValue, pbKeyValue, hex, jsonAny, jsonAttrs, jsonId, jsonNanos, jsonNum, appOf, serviceNameOf, str, type Attrs, type J } from './otlp.js';

// ---------------------------------------------------------------- logs

export interface OtelLog { time: number; severity: number; severityText: string; body: unknown; attrs: Attrs; traceId: string; spanId: string; scope: string }
export interface OtelLogResource { attrs: Attrs; logs: OtelLog[]; scopes: string[] }

const zeroId = (s: string) => !s || /^0+$/.test(s);

/** ExportLogsServiceRequest, protobuf. */
export function decodeLogsProtobuf(buf: Uint8Array): OtelLogResource[] {
  const out: OtelLogResource[] = [];
  const r = new Reader(buf);
  for (const [f, w] of r.fields()) {
    if (f !== 1 || w !== 2) { r.skip(w); continue; }
    const rl = r.sub();
    const res: OtelLogResource = { attrs: {}, logs: [], scopes: [] };
    for (const [g, x] of rl.fields()) {
      if (g === 1 && x === 2) { const re = rl.sub(); for (const [h, y] of re.fields()) { if (h === 1 && y === 2) pbKeyValue(re.sub(), res.attrs); else re.skip(y); } }
      else if (g === 2 && x === 2) {
        const sl = rl.sub();
        let scope = '';
        const recs: Reader[] = [];
        for (const [h, y] of sl.fields()) {
          if (h === 1 && y === 2) { const sc = sl.sub(); for (const [k, z] of sc.fields()) { if (k === 1 && z === 2) scope = sc.string(); else sc.skip(z); } }
          else if (h === 2 && y === 2) recs.push(sl.sub());
          else sl.skip(y);
        }
        if (scope) res.scopes.push(scope);
        for (const lr of recs) {
          const l: OtelLog = { time: 0, severity: 0, severityText: '', body: null, attrs: {}, traceId: '', spanId: '', scope };
          let observed = 0;
          for (const [k, z] of lr.fields()) {
            if (k === 1 && z === 1) l.time = lr.nanosAsMs();
            else if (k === 2 && z === 0) l.severity = lr.varint();
            else if (k === 3 && z === 2) l.severityText = lr.string();
            else if (k === 5 && z === 2) l.body = pbAnyValue(lr.sub());
            else if (k === 6 && z === 2) pbKeyValue(lr.sub(), l.attrs);
            else if (k === 9 && z === 2) l.traceId = hex(lr.bytes());
            else if (k === 10 && z === 2) l.spanId = hex(lr.bytes());
            else if (k === 11 && z === 1) observed = lr.nanosAsMs();
            else lr.skip(z);
          }
          if (!l.time) l.time = observed;
          res.logs.push(l);
        }
      } else rl.skip(x);
    }
    out.push(res);
  }
  return out;
}

const SEVERITY_NAMES: Record<string, number> = { SEVERITY_NUMBER_TRACE: 1, SEVERITY_NUMBER_DEBUG: 5, SEVERITY_NUMBER_INFO: 9, SEVERITY_NUMBER_WARN: 13, SEVERITY_NUMBER_ERROR: 17, SEVERITY_NUMBER_FATAL: 21 };

/** ExportLogsServiceRequest, JSON. */
export function decodeLogsJson(body: J): OtelLogResource[] {
  const out: OtelLogResource[] = [];
  for (const rl of (Array.isArray(body?.resourceLogs) ? body.resourceLogs : []) as J[]) {
    const res: OtelLogResource = { attrs: jsonAttrs(rl?.resource?.attributes), logs: [], scopes: [] };
    for (const sl of (Array.isArray(rl?.scopeLogs) ? rl.scopeLogs : []) as J[]) {
      const scope = typeof sl?.scope?.name === 'string' ? sl.scope.name : '';
      if (scope) res.scopes.push(scope);
      for (const lr of (Array.isArray(sl?.logRecords) ? sl.logRecords : []) as J[]) {
        const sev = typeof lr.severityNumber === 'string' ? SEVERITY_NAMES[lr.severityNumber.replace(/\d+$/, '')] ?? 0 : jsonNum(lr.severityNumber);
        res.logs.push({
          time: jsonNanos(lr.timeUnixNano) || jsonNanos(lr.observedTimeUnixNano), severity: sev, severityText: String(lr.severityText ?? ''),
          body: jsonAny(lr.body), attrs: jsonAttrs(lr.attributes), traceId: jsonId(lr.traceId), spanId: jsonId(lr.spanId), scope,
        });
      }
    }
    out.push(res);
  }
  return out;
}

/** The level a log record's severity number (or, without one, its text) stands for. */
export function levelOf(severity: number, text: string): string {
  if (severity >= 21) return 'fatal';
  if (severity >= 17) return 'error';
  if (severity >= 13) return 'warn';
  if (severity >= 9) return 'info';
  if (severity >= 5) return 'debug';
  if (severity >= 1) return 'trace';
  const t = text.toLowerCase();
  if (/^(fatal|crit|critical|emerg|alert)/.test(t)) return 'fatal';
  if (/^err/.test(t)) return 'error';
  if (/^warn/.test(t)) return 'warn';
  if (/^(debug|verbose)/.test(t)) return 'debug';
  if (/^trace/.test(t)) return 'trace';
  return 'info';
}

/** The message: the body, with a template's {Placeholders} filled from the attributes (.NET's ILogger sends both). */
function messageOf(l: OtelLog): { message: string; attrs: Attrs } {
  const attrs = { ...l.attrs };
  const template = typeof attrs['{OriginalFormat}'] === 'string' ? (attrs['{OriginalFormat}'] as string) : null;
  delete attrs['{OriginalFormat}'];
  let message = typeof l.body === 'string' ? l.body : l.body == null ? '' : JSON.stringify(l.body);
  if (!message && template) message = template;
  if (/\{[A-Za-z_@][\w.]*(?::[^}]*)?\}/.test(message)) {
    message = message.replace(/\{([@$]?)([A-Za-z_][\w.]*)(?::[^}]*)?\}/g, (whole, _p, k) => (attrs[k] !== undefined ? (typeof attrs[k] === 'string' ? (attrs[k] as string) : JSON.stringify(attrs[k])) : whole));
  }
  return { message, attrs };
}

/** One ingest payload per app, with its log records. */
export function logsToPayloads(resources: OtelLogResource[], now = Date.now()): IngestPayload[] {
  const byApp = new Map<string, { res: Attrs; scopes: Set<string>; logs: WireLog[] }>();
  for (const r of resources) {
    const id = serviceNameOf(r.attrs);
    let x = byApp.get(id);
    if (!x) byApp.set(id, (x = { res: r.attrs, scopes: new Set(), logs: [] }));
    for (const sc of r.scopes) x.scopes.add(sc);
    for (const l of r.logs) {
      const { message, attrs } = messageOf(l);
      const logger = str(l.scope) ?? str(attrs['log.logger']) ?? str(attrs['logger.name']) ?? 'otel';
      x.logs.push({
        ts: Math.round(l.time || now), level: levelOf(l.severity, l.severityText), message: message.slice(0, 8000), logger,
        traceId: zeroId(l.traceId) ? null : l.traceId, spanId: zeroId(l.spanId) ? null : l.spanId,
        ...(Object.keys(attrs).length ? { attrs } : {}),
      });
    }
  }
  return [...byApp].map(([id, x]) => ({ ...appOf(id, x.res, [...x.scopes]), sentAt: now, logs: x.logs }));
}

// ---------------------------------------------------------------- metrics

export interface OtelPoint { attrs: Attrs; start: number; time: number; value?: number; count?: number; sum?: number; min?: number; max?: number }
export interface OtelMetric { name: string; unit: string; kind: 'gauge' | 'sum' | 'histogram'; monotonic: boolean; cumulative: boolean; points: OtelPoint[]; scope: string }
export interface OtelMetricResource { attrs: Attrs; metrics: OtelMetric[]; scopes: string[] }

function pbNumberPoint(r: Reader): OtelPoint {
  const p: OtelPoint = { attrs: {}, start: 0, time: 0 };
  for (const [f, w] of r.fields()) {
    if (f === 2 && w === 1) p.start = r.nanosAsMs();
    else if (f === 3 && w === 1) p.time = r.nanosAsMs();
    else if (f === 4 && w === 1) p.value = r.double();
    else if (f === 6 && w === 1) { const v = r.fixed64(); p.value = v >= 2 ** 63 ? v - 2 ** 64 : v; }
    else if (f === 7 && w === 2) pbKeyValue(r.sub(), p.attrs);
    else r.skip(w);
  }
  return p;
}
function pbHistogramPoint(r: Reader): OtelPoint {
  const p: OtelPoint = { attrs: {}, start: 0, time: 0 };
  for (const [f, w] of r.fields()) {
    if (f === 2 && w === 1) p.start = r.nanosAsMs();
    else if (f === 3 && w === 1) p.time = r.nanosAsMs();
    else if (f === 4 && w === 1) p.count = r.fixed64();
    else if (f === 5 && w === 1) p.sum = r.double();
    else if (f === 9 && w === 2) pbKeyValue(r.sub(), p.attrs);
    else if (f === 11 && w === 1) p.min = r.double();
    else if (f === 12 && w === 1) p.max = r.double();
    else r.skip(w);
  }
  return p;
}

/** ExportMetricsServiceRequest, protobuf. */
export function decodeMetricsProtobuf(buf: Uint8Array): OtelMetricResource[] {
  const out: OtelMetricResource[] = [];
  const r = new Reader(buf);
  for (const [f, w] of r.fields()) {
    if (f !== 1 || w !== 2) { r.skip(w); continue; }
    const rm = r.sub();
    const res: OtelMetricResource = { attrs: {}, metrics: [], scopes: [] };
    for (const [g, x] of rm.fields()) {
      if (g === 1 && x === 2) { const re = rm.sub(); for (const [h, y] of re.fields()) { if (h === 1 && y === 2) pbKeyValue(re.sub(), res.attrs); else re.skip(y); } }
      else if (g === 2 && x === 2) {
        const sm = rm.sub();
        let scope = '';
        const ms: Reader[] = [];
        for (const [h, y] of sm.fields()) {
          if (h === 1 && y === 2) { const sc = sm.sub(); for (const [k, z] of sc.fields()) { if (k === 1 && z === 2) scope = sc.string(); else sc.skip(z); } }
          else if (h === 2 && y === 2) ms.push(sm.sub());
          else sm.skip(y);
        }
        if (scope) res.scopes.push(scope);
        for (const mr of ms) {
          const m: OtelMetric = { name: '', unit: '', kind: 'gauge', monotonic: false, cumulative: true, points: [], scope };
          let known = false;
          for (const [k, z] of mr.fields()) {
            if (k === 1 && z === 2) m.name = mr.string();
            else if (k === 3 && z === 2) m.unit = mr.string();
            else if ((k === 5 || k === 7 || k === 9) && z === 2) {
              known = true;
              m.kind = k === 5 ? 'gauge' : k === 7 ? 'sum' : 'histogram';
              const d = mr.sub();
              for (const [q, v] of d.fields()) {
                if (q === 1 && v === 2) m.points.push(k === 9 ? pbHistogramPoint(d.sub()) : pbNumberPoint(d.sub()));
                else if (q === 2 && v === 0) m.cumulative = d.varint() !== 1; // 1 = DELTA, 2 = CUMULATIVE
                else if (q === 3 && v === 0) m.monotonic = d.varint() !== 0;
                else d.skip(v);
              }
            } else mr.skip(z);
          }
          if (known && m.name) res.metrics.push(m);
        }
      } else rm.skip(x);
    }
    out.push(res);
  }
  return out;
}

/** ExportMetricsServiceRequest, JSON. */
export function decodeMetricsJson(body: J): OtelMetricResource[] {
  const out: OtelMetricResource[] = [];
  const point = (p: J): OtelPoint => ({
    attrs: jsonAttrs(p.attributes), start: jsonNanos(p.startTimeUnixNano), time: jsonNanos(p.timeUnixNano),
    ...(p.asDouble !== undefined ? { value: jsonNum(p.asDouble) } : p.asInt !== undefined ? { value: jsonNum(p.asInt) } : {}),
    ...(p.count !== undefined ? { count: jsonNum(p.count), sum: p.sum !== undefined ? jsonNum(p.sum) : undefined, min: p.min !== undefined ? jsonNum(p.min) : undefined, max: p.max !== undefined ? jsonNum(p.max) : undefined } : {}),
  });
  for (const rm of (Array.isArray(body?.resourceMetrics) ? body.resourceMetrics : []) as J[]) {
    const res: OtelMetricResource = { attrs: jsonAttrs(rm?.resource?.attributes), metrics: [], scopes: [] };
    for (const sm of (Array.isArray(rm?.scopeMetrics) ? rm.scopeMetrics : []) as J[]) {
      const scope = typeof sm?.scope?.name === 'string' ? sm.scope.name : '';
      if (scope) res.scopes.push(scope);
      for (const m of (Array.isArray(sm?.metrics) ? sm.metrics : []) as J[]) {
        const data = m.gauge ?? m.sum ?? m.histogram;
        if (!data || !m.name) continue;
        const temporality = data.aggregationTemporality;
        res.metrics.push({
          name: String(m.name), unit: String(m.unit ?? ''), kind: m.gauge ? 'gauge' : m.sum ? 'sum' : 'histogram',
          monotonic: !!data.isMonotonic, cumulative: !(temporality === 1 || temporality === 'AGGREGATION_TEMPORALITY_DELTA'),
          points: ((Array.isArray(data.dataPoints) ? data.dataPoints : []) as J[]).map(point), scope,
        });
      }
    }
    out.push(res);
  }
  return out;
}

/** The previous value of each cumulative series, to turn exports into per-interval values. */
export class CumulativeState {
  private last = new Map<string, { time: number; start: number; value: number; count?: number; sum?: number }>();
  /** The change since the previous export of this series; on its first export, the value when the series began within the interval. */
  delta(key: string, p: OtelPoint, interval = 120000): { value: number; count?: number; sum?: number; ms: number } | null {
    const prev = this.last.get(key);
    const cur = { time: p.time, start: p.start, value: p.value ?? 0, count: p.count, sum: p.sum };
    this.last.set(key, cur);
    if (this.last.size > 50000) this.last.clear();
    // A restarted process starts its series again (a new start time, or a value that went down).
    if (!prev || prev.start !== p.start || cur.value < prev.value || (cur.count ?? 0) < (prev.count ?? 0)) {
      return p.start && p.time - p.start <= interval ? { value: cur.value, count: cur.count, sum: cur.sum, ms: p.time - p.start } : null;
    }
    return { value: cur.value - prev.value, count: cur.count != null ? cur.count - (prev.count ?? 0) : undefined, sum: cur.sum != null ? cur.sum - (prev.sum ?? 0) : undefined, ms: p.time - prev.time };
  }
}

/** Metrics that repeat what traces already say, or runtime metrics read separately. */
const NOT_CUSTOM = /^(http|kestrel|aspnetcore|signalr|db\.client|rpc|dotnet|process|system|jvm|runtime|nodejs|v8js|go|python|microsoft\.aspnetcore|otel|messaging)\./;

const labelsOf = (a: Attrs): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(a).slice(0, 10)) if (v != null) out[k] = String(v).slice(0, 200);
  return out;
};
const seriesKey = (app: string, inst: string, name: string, a: Attrs) => `${app}\u0000${inst}\u0000${name}\u0000${JSON.stringify(Object.entries(a).sort())}`;

/** One ingest payload per app: a runtime sample from its runtime metrics, and its own metrics. */
export function metricsToPayloads(resources: OtelMetricResource[], state: CumulativeState, now = Date.now()): IngestPayload[] {
  const payloads: IngestPayload[] = [];
  for (const r of resources) {
    const id = serviceNameOf(r.attrs);
    const app = appOf(id, r.attrs, r.scopes);
    const inst = app.service.instance ?? 'otlp';
    const metrics: WireMetric[] = [];
    const rt: Partial<WireRuntime> & { threadPoolQueue?: number; threadPoolThreads?: number; platform?: string } = {};
    let rtTime = 0;
    const sumPoints = (m: OtelMetric, filter?: (a: Attrs) => boolean) => m.points.filter((p) => !filter || filter(p.attrs)).reduce((n, p) => n + (p.value ?? 0), 0);
    const cumulative = (m: OtelMetric, filter?: (a: Attrs) => boolean): { value: number; ms: number } | null => {
      let total = 0, ms = 0, any = false;
      for (const p of m.points) {
        if (filter && !filter(p.attrs)) continue;
        const d = m.cumulative ? state.delta(seriesKey(id, inst, m.name, p.attrs), p) : { value: p.value ?? 0, ms: p.time - p.start };
        if (!d) continue;
        total += d.value; ms = Math.max(ms, d.ms); any = true;
      }
      return any ? { value: total, ms } : null;
    };
    for (const m of r.metrics) {
      const t = Math.max(0, ...m.points.map((p) => p.time));
      const n = m.name;
      const mode = (a: Attrs) => String(a['cpu.mode'] ?? a['process.cpu.state'] ?? a.state ?? '');
      // .NET runtime: System.Runtime (.NET 9+) and OpenTelemetry.Instrumentation.Runtime / .Process names.
      if (n === 'dotnet.process.cpu.time' || n === 'process.cpu.time') {
        const user = cumulative(m, (a) => mode(a) === 'user');
        const sys = cumulative(m, (a) => mode(a) === 'system');
        if (user || sys) {
          const ms = Math.max(user?.ms ?? 0, sys?.ms ?? 0);
          const unit = m.unit === 'ms' ? 1 : 1000;
          rt.cpuUser = (user?.value ?? 0) * unit; rt.cpuSystem = (sys?.value ?? 0) * unit; rt.intervalMs = ms;
          if (ms > 0) rt.cpu = ((rt.cpuUser + rt.cpuSystem) / ms) * 100;
          rtTime = Math.max(rtTime, t);
        }
      } else if (n === 'dotnet.process.memory.working_set' || n === 'process.memory.usage' || n === 'process.runtime.dotnet.process.memory.working_set') {
        rt.rss = sumPoints(m); rtTime = Math.max(rtTime, t);
      } else if (n === 'dotnet.gc.last_collection.heap.size' || n === 'process.runtime.dotnet.gc.heap.size') {
        rt.heapUsed = sumPoints(m); rtTime = Math.max(rtTime, t);
      } else if (n === 'dotnet.gc.last_collection.memory.committed_size' || n === 'process.runtime.dotnet.gc.committed_memory.size') {
        rt.heapTotal = sumPoints(m); rtTime = Math.max(rtTime, t);
      } else if (n === 'dotnet.gc.collections' || n === 'process.runtime.dotnet.gc.collections.count') {
        const d = cumulative(m); if (d) { rt.gcCount = Math.round(d.value); rtTime = Math.max(rtTime, t); }
      } else if (n === 'dotnet.gc.pause.time' || n === 'process.runtime.dotnet.gc.pause.time') {
        const d = cumulative(m); if (d) { rt.gcMs = m.unit === 'ns' ? d.value / 1e6 : m.unit === 'ms' ? d.value : d.value * 1000; rtTime = Math.max(rtTime, t); }
      } else if (n === 'dotnet.thread_pool.queue.length' || n === 'process.runtime.dotnet.thread_pool.queue.length') {
        // A count since start in System.Runtime's first versions; the current length in the gauge form.
        rt.threadPoolQueue = m.kind === 'sum' && m.monotonic ? (cumulative(m)?.value ?? 0) : sumPoints(m); rtTime = Math.max(rtTime, t);
      } else if (n === 'dotnet.thread_pool.thread.count' || n === 'process.runtime.dotnet.thread_pool.threads.count') {
        rt.threadPoolThreads = sumPoints(m); rtTime = Math.max(rtTime, t);
      } else if (n === 'dotnet.process.cpu.count' || n === 'process.cpu.count') {
        rt.cores = sumPoints(m);
      } else if (!NOT_CUSTOM.test(n)) {
        // The app's own metrics. 0.29.1: the collector's IIS receiver names the site and application pool on the
        // resource, not the point: they become labels, so each site's and pool's series stay apart.
        const own = n.startsWith('iis.') ? Object.fromEntries(Object.entries(r.attrs).filter(([k]) => k.startsWith('iis.'))) : null;
        for (const p of m.points) {
          const ts = Math.round(p.time || now);
          const labels = labelsOf(own ? { ...own, ...p.attrs } : p.attrs);
          if (m.kind === 'histogram') {
            const d = m.cumulative ? state.delta(seriesKey(id, inst, n, p.attrs), p) : { value: 0, count: p.count, sum: p.sum, ms: 0 };
            if (!d || !d.count) continue;
            metrics.push({ ts, name: n, type: 'summary', labels, value: (d.sum ?? 0) / d.count, count: d.count, sum: d.sum, min: p.min ?? null, max: p.max ?? null });
          } else if (m.kind === 'sum' && m.monotonic) {
            const d = m.cumulative ? state.delta(seriesKey(id, inst, n, p.attrs), p) : { value: p.value ?? 0, ms: 0 };
            if (!d) continue;
            metrics.push({ ts, name: n, type: 'counter', labels, value: d.value, count: 1 });
          } else {
            metrics.push({ ts, name: n, type: 'gauge', labels, value: p.value ?? 0, count: 1, ...(m.kind === 'sum' ? { kind: 'additive' as const } : {}) });
          }
        }
      }
    }
    const runtime: WireRuntime[] = [];
    if (rtTime) {
      if (String(r.attrs['telemetry.sdk.language'] ?? '').toLowerCase() === 'dotnet' || rt.threadPoolThreads != null || rt.threadPoolQueue != null) rt.platform = 'dotnet';
      runtime.push({
        ts: Math.round(rtTime), cpu: rt.cpu ?? (null as never), rss: rt.rss ?? (null as never), heapUsed: rt.heapUsed ?? (null as never), heapTotal: rt.heapTotal ?? rt.heapUsed ?? (null as never),
        external: null as never, elDelayP50: null as never, elDelayP99: null as never, elDelayMax: null as never, elu: null as never,
        gcCount: rt.gcCount ?? (null as never), gcMs: rt.gcMs ?? (null as never), handles: null, inflight: null as never,
        ...(rt.cpuUser != null ? { cpuUser: rt.cpuUser, cpuSystem: rt.cpuSystem, intervalMs: rt.intervalMs } : {}),
        ...(rt.cores ? { cores: rt.cores } : {}),
        threadPoolQueue: rt.threadPoolQueue, threadPoolThreads: rt.threadPoolThreads, platform: rt.platform,
      } as WireRuntime);
    }
    if (runtime.length || metrics.length) payloads.push({ ...app, sentAt: now, runtime, metrics });
  }
  return payloads;
}

