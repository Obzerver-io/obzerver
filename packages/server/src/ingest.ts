import type { IngestPayload } from '@obzerver/node/protocol';
import { profileKey, micros, MINUTE, SLOT_MS, type Db } from './db.js';
import { recordFinding, scanText, leakFrame, frameFromAttrs, type SecretGroupEvent } from './secrets.js';
import { entryOf, entryOfSpan, insertLlm, priceSpan, contentSetting, type LlmEntry, type ContentKeep } from './llm.js';
import { overridesOf } from './pricing.js';
import { observe, type AttackEvent } from './attacks.js';
import { recordPackages } from './vulnerabilities.js';

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown, max = 2000): string | null => (v == null ? null : String(v).slice(0, max));
const json = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));

export interface NewErrorGroup { fingerprint: string; class: string; message: string; service: string; operation?: string | null; version: string | null }
export interface IngestCounts { traces: number; spans: number; errors: number; logs: number; runtime: number; metrics: number; llm?: number }
export type Ingest = (payload: IngestPayload) => IngestCounts;

/** Validates and stores one SDK batch in a single transaction. */

/** What a request carried (params, query, body shape, body), within limits: a misbehaving client can't fill the database. */
function requestInfo(r: unknown): Record<string, unknown> | undefined {
  if (!r || typeof r !== 'object') return undefined;
  const x = r as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (x.params && typeof x.params === 'object') {
    const p: Record<string, string> = {};
    for (const [k, v] of Object.entries(x.params as Record<string, unknown>).slice(0, 20)) p[String(k).slice(0, 100)] = String(v).slice(0, 200);
    if (Object.keys(p).length) out.params = p;
  }
  if (typeof x.query === 'string' && x.query) out.query = x.query.slice(0, 2000);
  if (typeof x.bodyShape === 'string' && x.bodyShape) out.bodyShape = x.bodyShape.slice(0, 2100);
  if (typeof x.body === 'string' && x.body) out.body = x.body.slice(0, 8192);
  return Object.keys(out).length ? out : undefined;
}

/** Rows a query returned or changed, when the driver reported it. */
/** A SQL Server session ID: 1 to 32767 (SPIDs are small positive integers). */
function sessionId(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 && n <= 32767 ? n : null;
}
function rowCount(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

/** An outbound call's HTTP status, when it is a real one. */
function httpStatus(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
}

export function createIngest(db: Db, { onNewErrorGroup, onSecret, onAttack }: { onNewErrorGroup?: (g: NewErrorGroup) => void; onSecret?: (e: SecretGroupEvent) => void; onAttack?: (e: AttackEvent) => void } = {}): Ingest {
  const st = {
    dbServer: db.prepare(`INSERT INTO db_servers(service, system, host, db, version, product, detail, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(service, system, host, db, version) DO UPDATE SET last_seen = MAX(db_servers.last_seen, excluded.last_seen),
        first_seen = MIN(db_servers.first_seen, excluded.first_seen), detail = COALESCE(excluded.detail, db_servers.detail), product = COALESCE(excluded.product, db_servers.product)`),
    upsertService: db.prepare(`INSERT INTO services(id, first_seen, last_seen, environment, sdk, node, frameworks, instances)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, environment = excluded.environment, sdk = excluded.sdk,
        node = excluded.node, frameworks = CASE WHEN excluded.frameworks = '[]' THEN services.frameworks ELSE excluded.frameworks END,
        instances = excluded.instances`),
    appVersion: db.prepare(`INSERT INTO app_versions(service, env, instance, version, last_seen) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(service, env, instance) DO UPDATE SET version = excluded.version, last_seen = excluded.last_seen WHERE excluded.version != version OR excluded.last_seen > last_seen + 60000`),
    trace: db.prepare(`INSERT INTO traces(trace_id, span_id, parent_span_id, service, version, instance, kind, name, method, route, path,
      status, duration, ts, user_id, failed, error_class, fingerprint, error_message, queue, queue_wait, attempt, sampled, data, env, tenant_id, rpc_code)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    span: db.prepare(`INSERT INTO spans(trace_row, trace_id, span_id, parent_id, service, name, kind, ts, start, duration, self, count, error,
      system, host, statement, operation, version, env, status, rows, error_text, rpc_code, orm, via, pool_waiting, pool_size, session_id, cache_hit) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    error: db.prepare(`INSERT INTO errors(ts, service, version, instance, trace_id, fingerprint, class, message, stack, frames, handled,
      http_status, operation, kind, user_id, code, env, tenant_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    groupInsert: db.prepare(`INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, first_version, handled)
      VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`),
    groupUpdate: db.prepare(`UPDATE error_groups SET last_seen = MAX(last_seen, ?), count = count + 1, message = ?,
      handled = MIN(handled, ?) WHERE fingerprint = ?`),
    groupReopen: db.prepare("UPDATE error_groups SET status = 'open', resolved_at = NULL WHERE fingerprint = ?"),
    log: db.prepare('INSERT INTO logs(ts, service, instance, level, message, logger, trace_id, span_id, attrs, env) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    runtime: db.prepare(`INSERT INTO runtime(ts, service, instance, cpu, rss, heap_used, heap_total, external, el_p50, el_p99, el_max, elu,
      gc_count, gc_ms, handles, inflight, cpu_user, cpu_system, interval_ms, cores, cpu_limit, heap_limit, mem_limit, env, tp_queue, tp_threads, platform)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    metric: db.prepare('INSERT INTO metrics(ts, service, name, type, labels, value, count, sum, min, max, env, kind, instance) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    version: db.prepare(`INSERT INTO trace_versions(service, version, first, last, http_n, http_first, http_last, sampled_n) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(service, version) DO UPDATE SET first = MIN(first, excluded.first), last = MAX(last, excluded.last), http_n = http_n + excluded.http_n,
        http_first = MIN(COALESCE(http_first, excluded.http_first), COALESCE(excluded.http_first, http_first)),
        http_last = MAX(COALESCE(http_last, excluded.http_last), COALESCE(excluded.http_last, http_last)), sampled_n = sampled_n + excluded.sampled_n`),
    spanMinute: db.prepare(`INSERT INTO span_minutes(operation, t, service, env, name, kind, calls, execs, self_us, total_us, traces) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation, t, service, env, name, kind) DO UPDATE SET calls = calls + excluded.calls, execs = execs + excluded.execs,
        self_us = self_us + excluded.self_us, total_us = total_us + excluded.total_us, traces = traces + excluded.traces`),
    slot: db.prepare('INSERT INTO slot_marks(slot, v) VALUES(?, 1) ON CONFLICT(slot) DO UPDATE SET v = v + 1'),
    profile: db.prepare(`INSERT INTO version_profile(service, version, key, calls, self_us) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(service, version, key) DO UPDATE SET calls = calls + excluded.calls, self_us = self_us + excluded.self_us`),
    serviceEnv: db.prepare(`INSERT INTO service_envs(service, env, first_seen, last_seen) VALUES(?, ?, ?, ?)
      ON CONFLICT(service, env) DO UPDATE SET last_seen = excluded.last_seen`),
  };

  return function ingest(payload: IngestPayload): IngestCounts {
    const svc = payload.service || ({} as IngestPayload['service']);
    const service = str(svc.id, 200) || 'unknown';
    const version = str(svc.version, 100);
    const instance = str(svc.instance, 200);
    const env = str(svc.environment, 40);
    const now = Date.now();
    if (env) st.serviceEnv.run(service, env, now, now);
    const newGroups: NewErrorGroup[] = [];
    const counts: IngestCounts = { traces: 0, spans: 0, errors: 0, logs: 0, runtime: 0, metrics: 0 };
    const list = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
    const secretEvents: SecretGroupEvent[] = [];
    const attackEvents: AttackEvent[] = [];
    // Which route or job a log line belongs to: from this batch, else from what is already stored.
    const traceNames = new Map<string, string>();
    for (const t of list(payload.traces)) if (t && typeof t.traceId === 'string' && t.name) traceNames.set(t.traceId, String(t.name).slice(0, 300));
    const operationOf = (traceId: unknown): string | null => {
      if (typeof traceId !== 'string' || !traceId) return null;
      const known = traceNames.get(traceId);
      if (known) return known;
      return db.get<{ name: string }>('SELECT name FROM traces WHERE trace_id = ? LIMIT 1', traceId)?.name ?? null;
    };
    const found = (f: Omit<Parameters<typeof recordFinding>[1], 'service' | 'version' | 'instance'>) => {
      const e = recordFinding(db, { ...f, service, version, instance });
      if (e) secretEvents.push(e);
    };

    let overrides: ReturnType<typeof overridesOf> | null = null;
    const prices = () => (overrides ??= overridesOf(db));
    const llmFromSpans: LlmEntry[] = [];
    const whose = new Map<string, { userId: string | null; tenantId: string | null }>();
    /** Mask secrets in an llm span's messages and output; what the server finds (OpenTelemetry senders don't mask)
     *  is reported as a leak, like the SDK's own reports. */
    const maskLlm = (a: Record<string, unknown>, at: { traceId: string | null; operation: string | null; ts: number }) => {
      const fix = (m: unknown, source: 'llm-prompt' | 'llm-response') => {
        if (!m || typeof m !== 'object') return;
        const o = m as { content?: unknown; toolCalls?: Array<{ args?: unknown }> };
        const scan = (v: string): string => {
          const r = scanText(v);
          for (const rule of r.rules) {
            found({ ts: at.ts, source, rule, logger: str(a.model, 100) ?? str(a.provider, 100), level: null, operation: at.operation, traceId: at.traceId, sample: (r.text ?? '').slice(0, 300), count: 1, detectedBy: 'server' });
          }
          return r.text ?? v;
        };
        if (typeof o.content === 'string') o.content = scan(o.content);
        for (const c of Array.isArray(o.toolCalls) ? o.toolCalls : []) if (typeof c?.args === 'string') c.args = scan(c.args);
      };
      for (const m of Array.isArray(a.messages) ? a.messages : []) fix(m, 'llm-prompt');
      fix(a.output, 'llm-response');
    };
    /** 0.23.2: what this project keeps of conversations (Settings): all of them, only failed calls', or none. */
    const contentMode = () => (mode ??= contentSetting(db).keep);
    let mode: ContentKeep | undefined;
    const keepContent = (sp: { error?: unknown; attrs?: Record<string, unknown> }) => {
      const m = contentMode();
      if (m === 'all' || !sp.attrs || (m === 'failed' && sp.error)) return;
      if (!('messages' in sp.attrs) && !('output' in sp.attrs)) return;
      delete sp.attrs.messages; delete sp.attrs.output; delete sp.attrs.truncated;
      sp.attrs.contentDropped = m;
    };
    db.tx(() => {
      const existing = db.get<{ instances: string | null }>('SELECT instances FROM services WHERE id = ?', service);
      let instances: Record<string, number> = {};
      try { instances = existing?.instances ? (JSON.parse(existing.instances) as Record<string, number>) : {}; } catch { instances = {}; }
      if (instance) instances[instance] = now;
      for (const [k, t] of Object.entries(instances)) if (now - t > 86400000) delete instances[k];
      st.upsertService.run(service, now, now, str(svc.environment, 50), payload.sdk ? (payload.sdk.version ? `${payload.sdk.name}@${payload.sdk.version}` : String(payload.sdk.name)) : null,
        str(svc.node, 30), JSON.stringify(Array.isArray(svc.frameworks) ? svc.frameworks.slice(0, 20) : []), JSON.stringify(instances));
      // 0.33.4: which version runs where, for the SBOM of that version. Written once a minute, and when it changes.
      st.appVersion.run(service, str(svc.environment, 50) ?? '', instance ?? '', str(svc.version, 100) ?? '', now);
      for (const d of list(svc.databases).slice(0, 50)) {
        const x = (d || {}) as unknown as Record<string, unknown>;
        const system = str(x.system, 30), dbVersion = str(x.version, 40);
        if (system && dbVersion) st.dbServer.run(service, system, str(x.host, 200) ?? '', str(x.db, 200) ?? '', dbVersion, str(x.product, 40), str(x.detail, 200), now, now);
      }

      // This batch's share of its version's totals.
      const v = { first: Infinity, last: -Infinity, http: 0, httpFirst: Infinity, httpLast: -Infinity, sampled: 0 };
      const profile = new Map<string, { calls: number; us: number }>();
      // The read cache's slots this batch writes into.
      const slots = new Set<number>();
      // Per minute and route: calls, own and total time per span name (whole minutes answer the route page).
      const minutes = new Map<string, { op: string; t: number; name: string; kind: string; calls: number; execs: number; self: number; total: number; traces: number; row: number }>();
      for (const t of list(payload.traces)) {
        if (!t || typeof t.traceId !== 'string' || num(t.duration) === null) continue;
        const ts = num(t.ts) || now;
        slots.add(Math.floor(ts / SLOT_MS) * SLOT_MS);
        if (ts < v.first) v.first = ts;
        if (ts > v.last) v.last = ts;
        if (t.kind !== 'job') { v.http++; if (ts < v.httpFirst) v.httpFirst = ts; if (ts > v.httpLast) v.httpLast = ts; }
        if (t.spans) v.sampled++;
        // 0.23.0: LLM spans priced, and secrets masked in their conversation (a safety net: the Node SDK masks them
        // already; OpenTelemetry SDKs may not). Their usage is kept below, when the batch has no usage records.
        for (const sp of list(t.spans)) {
          if (sp?.kind !== 'llm' || !sp.attrs) continue;
          maskLlm(sp.attrs, { traceId: str(t.traceId, 64), operation: str(t.name, 300), ts: num(t.ts) || now });
          keepContent(sp);
          priceSpan(sp, prices());
          if (!Array.isArray(payload.llm)) { const e = entryOfSpan({ traceId: t.traceId, ts: num(t.ts) || now, name: str(t.name, 300) || 'unknown', userId: str(t.userId, 200), tenantId: str(t.tenantId, 200) }, sp as never); if (e) llmFromSpans.push(e); }
          else whose.set(str(t.traceId, 64) ?? '', { userId: str(t.userId, 200), tenantId: str(t.tenantId, 200) });
        }
        const data = { tags: t.tags, capture: t.capture, request: requestInfo(t.request), spansSkipped: t.spansSkipped ? true : undefined, keptBy: typeof t.keptBy === 'string' && /^(failed|error|slow|expensive|rule)$/.test(t.keptBy) ? t.keptBy : undefined, spans: Array.isArray(t.spans) ? t.spans : undefined, graphql: graphqlInfo(t.graphql), rpc: rpcInfo(t.rpc) };
        const { lastId: row } = st.trace.run(
          str(t.traceId, 64), str(t.spanId, 32), str(t.parentSpanId, 32), service, version, instance,
          t.kind === 'job' ? 'job' : 'http', str(t.name, 300) || 'unknown', str(t.method, 12), str(t.route, 300), str(t.path, 500),
          num(t.status), num(t.duration), ts, str(t.userId, 200), t.failed ? 1 : 0, str(t.errorClass, 200), str(t.fingerprint, 32),
          str(t.errorMessage, 300), str(t.queue, 100), num(t.queueWait), num(t.attempt), t.spans ? 1 : 0, JSON.stringify(data), env, str(t.tenantId, 200),
          rpcCode(t.rpc && typeof t.rpc === 'object' ? (t.rpc as { code?: unknown }).code : null),
        );
        counts.traces++;
        // 0.33.1: is this request part of an attack? Its address goes to the security event, never into the request above.
        if (t.kind !== 'job') { const e = observe(db, t, { service, env, ts }); if (e) attackEvents.push(e); }
        for (const s of list(t.spans)) {
          if (!s || !s.parentId) continue; // the root span is the trace row itself
          const a = (s.attrs || {}) as Record<string, unknown>;
          const spanName = str(s.name, 300) || 'span';
          const spanKind = str(s.kind, 20) || 'function';
          const statement = str(a.statement || a.url, 2000);
          const host = str(a.host, 200);
          const calls = num(s.count) || 1;
          const self = num(s.self) || 0;
          st.span.run(row, t.traceId, str(s.id, 32), str(s.parentId, 32), service, spanName, spanKind,
            ts, num(s.start), num(s.duration) || 0, self, calls, s.error ? 1 : 0,
            str(a.system, 30), host, statement, str(t.name, 300), version, env, spanKind === 'http' ? httpStatus(a.status) : null,
            spanKind === 'db' ? rowCount(a.rows) : null, s.error ? str(s.error, 300) : null, spanKind === 'http' ? rpcCode(a.rpcCode) : null,
            str(a.orm, 30), spanKind === 'db' ? str(a.via, 300) : null,
            spanKind === 'pool' ? rowCount(a.waiting) : null, spanKind === 'pool' ? rowCount(a.size) : null,
            // 0.22.0: the SQL Server session (SPID) the statement ran on, for the SQL Server collector's link.
            spanKind === 'db' && a.system === 'mssql' ? sessionId(a.spid) : null,
            // 0.25.3: a cache read that found its key (1) or didn't (0): Redis GETs from the SDK, Hazelcast and others over OTLP.
            spanKind === 'db' && calls === 1 && typeof a.hit === 'boolean' ? (a.hit ? 1 : 0) : null);
          const op = str(t.name, 300);
          if (op) {
            const m = Math.floor(ts / MINUTE) * MINUTE;
            const k = `${m}\u0000${op}\u0000${spanName}\u0000${spanKind}`;
            const x = minutes.get(k);
            const us = micros(num(s.duration) || 0);
            if (x) { x.calls++; x.execs += calls; x.self += micros(self); x.total += us; if (x.row !== row) { x.traces++; x.row = row; } }
            else minutes.set(k, { op, t: m, name: spanName, kind: spanKind, calls: 1, execs: calls, self: micros(self), total: us, traces: 1, row });
          }
          if (version) {
            const k = profileKey(spanKind, spanName, statement, host);
            const p = profile.get(k);
            if (p) { p.calls += calls; p.us += micros(self); } else profile.set(k, { calls, us: micros(self) });
          }
          counts.spans++;
        }
      }
      for (const t of slots) st.slot.run(t);
      for (const x of minutes.values()) st.spanMinute.run(x.op, x.t, service, env ?? '', x.name, x.kind, x.calls, x.execs, x.self, x.total, x.traces);
      if (version && v.last >= v.first) {
        st.version.run(service, version, v.first, v.last, v.http, v.http ? v.httpFirst : null, v.http ? v.httpLast : null, v.sampled);
        for (const [k, p] of profile) st.profile.run(service, version, k, p.calls, p.us);
      }

      // LLM usage: the SDK's records (every call), else what the llm spans said.
      const llmEntries = Array.isArray(payload.llm) ? payload.llm.map((x) => entryOf(x as unknown as Record<string, unknown>)).filter((x): x is LlmEntry => !!x) : llmFromSpans;
      // A user or tenant set after the call (later in the request) is on the trace: the call gets it too.
      for (const e of llmEntries) {
        const w = e.traceId ? whose.get(e.traceId) : undefined;
        if (w) { e.userId ??= w.userId; e.tenantId ??= w.tenantId; }
      }
      if (llmEntries.length) counts.llm = insertLlm(db, { service, env, version }, llmEntries.slice(0, 20000), prices());

      for (const e of list(payload.errors)) {
        if (!e || !e.fingerprint) continue;
        const ts = num(e.ts) || now;
        const handled = e.handled ? 1 : 0;
        // Safety net: a secret in an error message is redacted before it is stored, and reported.
        const msg = scanText(str(e.message, 2000));
        const stack = scanText(str(e.stack, 8000));
        e.message = msg.text ?? e.message;
        for (const rule of new Set([...msg.rules, ...stack.rules])) {
          found({ ts, source: 'error', rule, logger: null, level: 'error', operation: str(e.operation, 300), traceId: str(e.traceId, 64), sample: msg.text || stack.text || '', count: 1, detectedBy: 'server',
            frame: leakFrame(Array.isArray(e.frames) ? e.frames.find((f: any) => f && f.inApp) : null) });
        }
        st.error.run(ts, service, version, instance, str(e.traceId, 64), str(e.fingerprint, 32), str(e.class, 200), msg.text,
          stack.text, json(e.frames), handled, num(e.httpStatus ?? e.status), str(e.operation, 300), str(e.kind, 20), str(e.userId, 200), str(e.code, 100), env, str(e.tenantId, 200));
        counts.errors++;
        const g = db.get<{ status: string; resolved_at: number | null }>('SELECT status, resolved_at FROM error_groups WHERE fingerprint = ?', e.fingerprint);
        if (!g) {
          st.groupInsert.run(e.fingerprint, str(e.class, 200), str(e.message, 500), service, str(e.operation, 300), ts, ts, version, handled);
          if (!handled) newGroups.push({ fingerprint: e.fingerprint, class: e.class, message: e.message, service, operation: e.operation, version });
        } else {
          st.groupUpdate.run(ts, str(e.message, 500), handled, e.fingerprint);
          if (g.status === 'resolved' && ts > (g.resolved_at || 0)) st.groupReopen.run(e.fingerprint);
        }
      }

      for (const l of list(payload.logs)) {
        if (!l) continue;
        const ts = num(l.ts) || now;
        const msg = scanText(str(l.message, 8000) || '');
        const attrs = scanText(json(l.attrs));
        st.log.run(ts, service, instance, str(l.level, 10) || 'info', msg.text || '', str(l.logger, 100), str(l.traceId, 64), str(l.spanId, 32), attrs.text, env);
        counts.logs++;
        for (const rule of new Set([...msg.rules, ...attrs.rules])) {
          found({ ts, source: 'log', rule, logger: str(l.logger, 100), level: str(l.level, 10), operation: operationOf(l.traceId), traceId: str(l.traceId, 64), sample: msg.text || '', count: 1, detectedBy: 'server',
            frame: frameFromAttrs(l.attrs && typeof l.attrs === 'object' ? l.attrs : null) });
        }
      }

      // Secrets the SDK already redacted, and reports so the code that logs them gets fixed.
      for (const x of list(payload.secrets)) {
        if (!x || !x.rule) continue;
        found({
          ts: num(x.ts) || now, source: x.source === 'error' || x.source === 'llm-prompt' || x.source === 'llm-response' ? x.source : 'log', rule: str(x.rule, 40)!, logger: str(x.logger, 100), level: str(x.level, 10),
          // The trace's final name (route template) beats what the SDK knew mid-request.
          operation: operationOf(x.traceId) ?? str(x.operation, 300), traceId: str(x.traceId, 64), sample: scanText(str(x.sample, 300)).text || '',
          count: Math.max(1, Math.min(1e6, num(x.count) || 1)), detectedBy: 'sdk', frame: leakFrame(x.frame),
        });
      }

      if (Array.isArray(payload.packages) && payload.packages.length) recordPackages(db, payload.packages, { service, env, instance });

      for (const p of list(payload.runtime)) {
        if (!p) continue;
        st.runtime.run(num(p.ts) || now, service, instance, num(p.cpu), num(p.rss), num(p.heapUsed), num(p.heapTotal), num(p.external),
          num(p.elDelayP50), num(p.elDelayP99), num(p.elDelayMax), num(p.elu), num(p.gcCount), num(p.gcMs), num(p.handles), num(p.inflight),
          num(p.cpuUser), num(p.cpuSystem), num(p.intervalMs), num(p.cores), num(p.cpuLimit), num(p.heapLimit), num(p.memLimit), env,
          num(p.threadPoolQueue), num(p.threadPoolThreads), p.platform === 'dotnet' ? 'dotnet' : null);
        counts.runtime++;
      }

      for (const m of list(payload.metrics)) {
        if (!m || !m.name) continue;
        st.metric.run(num(m.ts) || now, service, str(m.name, 200), str(m.type, 20), json(m.labels || {}), num(m.value), num(m.count), num(m.sum), num(m.min), num(m.max), env,
          m.type === 'gauge' && ['additive', 'ratio', 'peak'].includes(m.kind as string) ? m.kind : null, instance);
        counts.metrics++;
      }
    });
    if (onNewErrorGroup) for (const g of newGroups) { try { onNewErrorGroup(g); } catch { /* alerting must not break ingest */ } }
    if (onAttack) for (const e of attackEvents) { try { onAttack(e); } catch { /* alerting must not break ingest */ } }
    if (onSecret) for (const e of secretEvents) { try { onSecret(e); } catch { /* alerting must not break ingest */ } }
    return counts;
  };
}

/** A GraphQL request's operation, as the SDK reports it (only the fields the dashboard shows). */
/** A gRPC status code, 0 to 16. */
function rpcCode(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 16 ? v : null;
}

/** What a gRPC call was: service, method, call style, status code, messages each way. */
function rpcInfo(r: unknown): Record<string, unknown> | undefined {
  if (!r || typeof r !== 'object') return undefined;
  const o = r as Record<string, unknown>;
  const count = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined);
  return {
    system: 'grpc', service: str(o.service, 200) || '', method: str(o.method, 200) || '',
    type: ['unary', 'serverStream', 'clientStream', 'bidi'].includes(String(o.type)) ? String(o.type) : 'unary',
    code: rpcCode(o.code) ?? 2, messagesIn: count(o.messagesIn), messagesOut: count(o.messagesOut),
  };
}

function graphqlInfo(g: unknown): Record<string, unknown> | undefined {
  if (!g || typeof g !== 'object') return undefined;
  const o = g as Record<string, unknown>;
  const type = ['query', 'mutation', 'subscription'].includes(String(o.type)) ? String(o.type) : 'query';
  return {
    type, operation: typeof o.operation === 'string' ? o.operation.slice(0, 200) : null,
    fields: Array.isArray(o.fields) ? o.fields.slice(0, 20).map((f) => String(f).slice(0, 100)) : [],
    document: typeof o.document === 'string' ? o.document.slice(0, 4100) : undefined,
    errors: Math.max(0, Math.floor(Number(o.errors) || 0)), clientErrors: Math.max(0, Math.floor(Number(o.clientErrors) || 0)),
    ...(Number(o.batch) > 1 ? { batch: Math.floor(Number(o.batch)) } : {}),
  };
}
