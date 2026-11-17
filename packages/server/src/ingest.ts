import type { IngestPayload } from '@obzerver/node/protocol';
import type { Db } from './db.js';

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown, max = 2000): string | null => (v == null ? null : String(v).slice(0, max));
const json = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));

export interface NewErrorGroup { fingerprint: string; class: string; message: string; service: string; operation?: string | null; version: string | null }
export interface IngestCounts { traces: number; spans: number; errors: number; logs: number; runtime: number; metrics: number }
export type Ingest = (payload: IngestPayload) => IngestCounts;

/** Validates and stores one SDK batch in a single transaction. */
export function createIngest(db: Db, { onNewErrorGroup }: { onNewErrorGroup?: (g: NewErrorGroup) => void } = {}): Ingest {
  const st = {
    upsertService: db.prepare(`INSERT INTO services(id, first_seen, last_seen, environment, sdk, node, frameworks, instances)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, environment = excluded.environment, sdk = excluded.sdk,
        node = excluded.node, frameworks = CASE WHEN excluded.frameworks = '[]' THEN services.frameworks ELSE excluded.frameworks END,
        instances = excluded.instances`),
    trace: db.prepare(`INSERT INTO traces(trace_id, span_id, parent_span_id, service, version, instance, kind, name, method, route, path,
      status, duration, ts, user_id, failed, error_class, fingerprint, error_message, queue, queue_wait, attempt, sampled, data)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    span: db.prepare(`INSERT INTO spans(trace_row, trace_id, span_id, parent_id, service, name, kind, ts, start, duration, self, count, error,
      system, host, statement, operation, version) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    error: db.prepare(`INSERT INTO errors(ts, service, version, instance, trace_id, fingerprint, class, message, stack, frames, handled,
      http_status, operation, kind, user_id, code) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    groupInsert: db.prepare(`INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, first_version, handled)
      VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`),
    groupUpdate: db.prepare(`UPDATE error_groups SET last_seen = MAX(last_seen, ?), count = count + 1, message = ?,
      handled = MIN(handled, ?) WHERE fingerprint = ?`),
    groupReopen: db.prepare("UPDATE error_groups SET status = 'open', resolved_at = NULL WHERE fingerprint = ?"),
    log: db.prepare('INSERT INTO logs(ts, service, instance, level, message, logger, trace_id, span_id, attrs) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    runtime: db.prepare(`INSERT INTO runtime(ts, service, instance, cpu, rss, heap_used, heap_total, external, el_p50, el_p99, el_max, elu,
      gc_count, gc_ms, handles, inflight, cpu_user, cpu_system, interval_ms, cores, cpu_limit, heap_limit, mem_limit)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    metric: db.prepare('INSERT INTO metrics(ts, service, name, type, labels, value, count, sum, min, max) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  };

  return function ingest(payload: IngestPayload): IngestCounts {
    const svc = payload.service || ({} as IngestPayload['service']);
    const service = str(svc.id, 200) || 'unknown';
    const version = str(svc.version, 100);
    const instance = str(svc.instance, 200);
    const now = Date.now();
    const newGroups: NewErrorGroup[] = [];
    const counts: IngestCounts = { traces: 0, spans: 0, errors: 0, logs: 0, runtime: 0, metrics: 0 };
    const list = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);

    db.tx(() => {
      const existing = db.get<{ instances: string | null }>('SELECT instances FROM services WHERE id = ?', service);
      let instances: Record<string, number> = {};
      try { instances = existing?.instances ? (JSON.parse(existing.instances) as Record<string, number>) : {}; } catch { instances = {}; }
      if (instance) instances[instance] = now;
      for (const [k, t] of Object.entries(instances)) if (now - t > 86400000) delete instances[k];
      st.upsertService.run(service, now, now, str(svc.environment, 50), payload.sdk ? `${payload.sdk.name}@${payload.sdk.version}` : null,
        str(svc.node, 30), JSON.stringify(Array.isArray(svc.frameworks) ? svc.frameworks.slice(0, 20) : []), JSON.stringify(instances));

      for (const t of list(payload.traces)) {
        if (!t || typeof t.traceId !== 'string' || num(t.duration) === null) continue;
        const ts = num(t.ts) || now;
        const data = { tags: t.tags, capture: t.capture, spans: Array.isArray(t.spans) ? t.spans : undefined };
        const { lastId: row } = st.trace.run(
          str(t.traceId, 64), str(t.spanId, 32), str(t.parentSpanId, 32), service, version, instance,
          t.kind === 'job' ? 'job' : 'http', str(t.name, 300) || 'unknown', str(t.method, 10), str(t.route, 300), str(t.path, 500),
          num(t.status), num(t.duration), ts, str(t.userId, 200), t.failed ? 1 : 0, str(t.errorClass, 200), str(t.fingerprint, 32),
          str(t.errorMessage, 300), str(t.queue, 100), num(t.queueWait), num(t.attempt), t.spans ? 1 : 0, JSON.stringify(data),
        );
        counts.traces++;
        for (const s of list(t.spans)) {
          if (!s || !s.parentId) continue; // the root span is the trace row itself
          const a = (s.attrs || {}) as Record<string, unknown>;
          st.span.run(row, t.traceId, str(s.id, 32), str(s.parentId, 32), service, str(s.name, 300) || 'span', str(s.kind, 20) || 'function',
            ts, num(s.start), num(s.duration) || 0, num(s.self) || 0, num(s.count) || 1, s.error ? 1 : 0,
            str(a.system, 30), str(a.host, 200), str(a.statement || a.url, 2000), str(t.name, 300), version);
          counts.spans++;
        }
      }

      for (const e of list(payload.errors)) {
        if (!e || !e.fingerprint) continue;
        const ts = num(e.ts) || now;
        const handled = e.handled ? 1 : 0;
        st.error.run(ts, service, version, instance, str(e.traceId, 64), str(e.fingerprint, 32), str(e.class, 200), str(e.message, 2000),
          str(e.stack, 8000), json(e.frames), handled, num(e.httpStatus ?? e.status), str(e.operation, 300), str(e.kind, 20), str(e.userId, 200), str(e.code, 100));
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
        st.log.run(num(l.ts) || now, service, instance, str(l.level, 10) || 'info', str(l.message, 8000) || '', str(l.logger, 100), str(l.traceId, 64), str(l.spanId, 32), json(l.attrs));
        counts.logs++;
      }

      for (const p of list(payload.runtime)) {
        if (!p) continue;
        st.runtime.run(num(p.ts) || now, service, instance, num(p.cpu), num(p.rss), num(p.heapUsed), num(p.heapTotal), num(p.external),
          num(p.elDelayP50), num(p.elDelayP99), num(p.elDelayMax), num(p.elu), num(p.gcCount), num(p.gcMs), num(p.handles), num(p.inflight),
          num(p.cpuUser), num(p.cpuSystem), num(p.intervalMs), num(p.cores), num(p.cpuLimit), num(p.heapLimit), num(p.memLimit));
        counts.runtime++;
      }

      for (const m of list(payload.metrics)) {
        if (!m || !m.name) continue;
        st.metric.run(num(m.ts) || now, service, str(m.name, 200), str(m.type, 20), json(m.labels || {}), num(m.value), num(m.count), num(m.sum), num(m.min), num(m.max));
        counts.metrics++;
      }
    });
    if (onNewErrorGroup) for (const g of newGroups) { try { onNewErrorGroup(g); } catch { /* alerting must not break ingest */ } }
    return counts;
  };
}
