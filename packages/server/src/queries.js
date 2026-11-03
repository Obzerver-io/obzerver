// Read-side queries shared by the dashboard API and the MCP server.

const BUCKETS = [10e3, 30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3];

export function bucketFor(from, to, target = 60) {
  const span = Math.max(1, to - from);
  return BUCKETS.find((b) => span / b <= target) || BUCKETS[BUCKETS.length - 1];
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const parse = (s, fb = null) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };

/** Normalise the common window params. */
export function windowOf(q = {}) {
  const now = Date.now();
  const to = Number(q.to) || now;
  const from = Number(q.from) || to - (Number(q.range) || 3600e3);
  return { from, to, service: q.service || null };
}

function scope(w, alias = '') {
  const a = alias ? `${alias}.` : '';
  const cond = [`${a}ts >= ?`, `${a}ts <= ?`];
  const args = [w.from, w.to];
  if (w.service) { cond.push(`${a}service = ?`); args.push(w.service); }
  return { sql: cond.join(' AND '), args };
}

function stats(rows) {
  const d = rows.map((r) => r.duration).sort((a, b) => a - b);
  const failed = rows.filter((r) => r.failed).length;
  return {
    calls: rows.length,
    failed,
    failureRate: rows.length ? round((failed / rows.length) * 100, 2) : 0,
    avg: round(avg(d)),
    p50: round(percentile(d, 50)),
    p95: round(percentile(d, 95)),
    p99: round(percentile(d, 99)),
    max: round(d[d.length - 1] ?? null),
    totalTime: round(d.reduce((a, b) => a + b, 0), 0),
  };
}

/** Time series of count / failures / avg / p95 per bucket. */
function series(rows, w, extra) {
  const size = bucketFor(w.from, w.to);
  const start = Math.floor(w.from / size) * size;
  const n = Math.ceil((w.to - start) / size);
  const b = Array.from({ length: n }, (_, i) => ({ t: start + i * size, d: [], failed: 0, s2: 0, s4: 0, s5: 0, qw: [] }));
  for (const r of rows) {
    const i = Math.floor((r.ts - start) / size);
    if (i < 0 || i >= n) continue;
    const x = b[i];
    x.d.push(r.duration);
    if (r.failed) x.failed++;
    if (r.status >= 500) x.s5++; else if (r.status >= 400) x.s4++; else x.s2++;
    if (r.queue_wait != null) x.qw.push(r.queue_wait);
  }
  return {
    bucketMs: size,
    points: b.map((x) => {
      x.d.sort((p, q) => p - q);
      const o = {
        t: x.t, count: x.d.length, rpm: round(x.d.length / (size / 60000), 2), failed: x.failed,
        s2xx: x.s2, s4xx: x.s4, s5xx: x.s5,
        avg: round(avg(x.d)), p95: round(percentile(x.d, 95)), p50: round(percentile(x.d, 50)),
        failureRate: x.d.length ? round((x.failed / x.d.length) * 100) : 0,
      };
      if (extra === 'job') { x.qw.sort((p, q) => p - q); o.queueWaitAvg = round(avg(x.qw)); o.queueWaitP95 = round(percentile(x.qw, 95)); }
      return o;
    }),
  };
}

// ------------------------------------------------------------------ meta / overview

export function meta(db) {
  const services = db.prepare('SELECT * FROM services ORDER BY last_seen DESC').all().map((s) => ({
    id: s.id, firstSeen: s.first_seen, lastSeen: s.last_seen, environment: s.environment, sdk: s.sdk, node: s.node,
    frameworks: parse(s.frameworks, []), instances: Object.keys(parse(s.instances, {})),
  }));
  const versions = db.prepare('SELECT service, version, MIN(ts) first, MAX(ts) last FROM traces WHERE version IS NOT NULL GROUP BY service, version ORDER BY first').all();
  const counts = db.prepare('SELECT (SELECT COUNT(*) FROM traces) traces, (SELECT COUNT(*) FROM errors) errors, (SELECT COUNT(*) FROM logs) logs').get();
  const unread = db.prepare('SELECT COUNT(*) n FROM alert_events WHERE read = 0 AND state = ?').get('firing').n;
  const openIssues = db.prepare("SELECT COUNT(*) n FROM issues WHERE status NOT IN ('closed','resolved')").get().n;
  return { services, versions, counts, unreadAlerts: unread, openIssues, now: Date.now() };
}

export function overview(db, w) {
  const s = scope(w);
  const http = db.prepare(`SELECT ts, duration, failed, status FROM traces WHERE kind = 'http' AND ${s.sql}`).all(...s.args);
  const prevW = { ...w, from: w.from - (w.to - w.from), to: w.from };
  const ps = scope(prevW);
  const prev = db.prepare(`SELECT duration, failed, status FROM traces WHERE kind = 'http' AND ${ps.sql}`).all(...ps.args);
  const jobs = db.prepare(`SELECT ts, duration, failed, queue_wait, status FROM traces WHERE kind = 'job' AND ${s.sql}`).all(...s.args);
  const minutes = (w.to - w.from) / 60000;
  const cur = stats(http);
  const pre = stats(prev);
  const ops = operations(db, w, 'http');
  const errorCount = db.prepare(`SELECT COUNT(*) n FROM errors WHERE handled = 0 AND ${s.sql}`).get(...s.args).n;
  const users = db.prepare(`SELECT COUNT(DISTINCT user_id) n FROM traces WHERE user_id IS NOT NULL AND ${s.sql}`).get(...s.args).n;
  const logCounts = db.prepare(`SELECT level, COUNT(*) n FROM logs WHERE ${s.sql} GROUP BY level`).all(...s.args);
  const runtime = db.prepare(`SELECT r.* FROM runtime r JOIN (SELECT service, instance, MAX(ts) mts FROM runtime WHERE ${s.sql} GROUP BY service, instance) m
    ON r.service = m.service AND r.instance = m.instance AND r.ts = m.mts`).all(...s.args);
  const firing = db.prepare("SELECT id, name, type, last_value, last_change FROM alert_rules WHERE state = 'firing' AND enabled = 1").all();
  const s4 = http.filter((r) => r.status >= 400 && r.status < 500).length;
  return {
    kpis: {
      requests: cur.calls, rpm: round(cur.calls / minutes, 2), failureRate: cur.failureRate, failed: cur.failed, clientErrors: s4,
      avg: cur.avg, p95: cur.p95, p99: cur.p99, errors: errorCount, users,
      prev: { requests: pre.calls, failureRate: pre.failureRate, avg: pre.avg, p95: pre.p95 },
      jobs: jobs.length, jobsFailed: jobs.filter((j) => j.failed).length,
    },
    series: series(http, w),
    jobSeries: series(jobs, w, 'job'),
    topByTime: [...ops].sort((a, b) => b.totalTime - a.totalTime).slice(0, 6),
    slowest: [...ops].filter((o) => o.calls >= 3).sort((a, b) => b.p95 - a.p95).slice(0, 6),
    mostFailing: [...ops].filter((o) => o.failed > 0).sort((a, b) => b.failureRate - a.failureRate).slice(0, 6),
    errorGroups: errorGroups(db, w, { handled: '0' }).slice(0, 6),
    logCounts: Object.fromEntries(logCounts.map((l) => [l.level, l.n])),
    runtime: runtime.map((r) => ({ service: r.service, instance: r.instance, cpu: round(r.cpu), rss: r.rss, elP99: round(r.el_p99), elu: round(r.elu), ts: r.ts })),
    firing,
  };
}

// ------------------------------------------------------------------ operations

export function operations(db, w, kind = 'http') {
  const s = scope(w);
  const rows = db.prepare(`SELECT service, name, method, route, duration, failed, status, ts, queue, queue_wait FROM traces WHERE kind = ? AND ${s.sql}`).all(kind, ...s.args);
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.service}\u0000${r.name}`;
    if (!groups.has(k)) groups.set(k, { service: r.service, name: r.name, method: r.method, route: r.route, queue: r.queue, rows: [] });
    groups.get(k).rows.push(r);
  }
  const minutes = (w.to - w.from) / 60000;
  const size = bucketFor(w.from, w.to, 24);
  const start = Math.floor(w.from / size) * size;
  const n = Math.ceil((w.to - start) / size);
  return [...groups.values()].map((g) => {
    const st = stats(g.rows);
    const spark = new Array(n).fill(0);
    for (const r of g.rows) { const i = Math.floor((r.ts - start) / size); if (i >= 0 && i < n) spark[i]++; }
    const out = {
      service: g.service, name: g.name, method: g.method, route: g.route, ...st,
      rpm: round(st.calls / minutes, 2), lastSeen: Math.max(...g.rows.map((r) => r.ts)), spark,
      s4xx: g.rows.filter((r) => r.status >= 400 && r.status < 500).length,
    };
    if (kind === 'job') {
      const qw = g.rows.map((r) => r.queue_wait).filter((v) => v != null).sort((a, b) => a - b);
      out.queue = g.queue; out.queueWaitAvg = round(avg(qw)); out.queueWaitP95 = round(percentile(qw, 95));
    }
    return out;
  }).sort((a, b) => b.calls - a.calls);
}

export function operation(db, w, { kind = 'http', name, service, sort = 'recent', filter = 'all', limit = 50, offset = 0 }) {
  const s = scope(w);
  const svcCond = service ? ' AND service = ?' : '';
  const svcArgs = service ? [service] : [];
  const rows = db.prepare(`SELECT id, ts, duration, failed, status, queue_wait, user_id, trace_id, version FROM traces WHERE kind = ? AND name = ? AND ${s.sql}${svcCond}`)
    .all(kind, name, ...s.args, ...svcArgs);
  const st = stats(rows);
  const statuses = {};
  for (const r of rows) statuses[r.status ?? 'none'] = (statuses[r.status ?? 'none'] || 0) + 1;
  // latency histogram (log buckets)
  const edges = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, Infinity];
  const hist = edges.map((e, i) => ({ le: e, label: i === edges.length - 1 ? `>${edges[i - 1]}ms` : `≤${e}ms`, count: 0 }));
  for (const r of rows) hist[edges.findIndex((e) => r.duration <= e)].count++;
  while (hist.length > 1 && hist[hist.length - 1].count === 0) hist.pop();

  let where = `kind = ? AND name = ? AND ${s.sql}${svcCond}`;
  const args = [kind, name, ...s.args, ...svcArgs];
  if (filter === 'failed') where += ' AND failed = 1';
  if (filter === 'slow' && st.p95 != null) { where += ' AND duration >= ?'; args.push(st.p95); }
  const order = sort === 'slowest' ? 'duration DESC' : sort === 'fastest' ? 'duration ASC' : 'ts DESC';
  const executions = db.prepare(`SELECT id, ts, duration, failed, status, user_id, trace_id, version, instance, error_class, error_message, queue_wait, attempt, sampled
    FROM traces WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, Number(limit), Number(offset));
  const total = db.prepare(`SELECT COUNT(*) n FROM traces WHERE ${where}`).get(...args).n;

  // Where the time goes for this operation (own time per span name)
  const ss = scope(w, 's');
  const breakdown = db.prepare(`SELECT s.name, s.kind, COUNT(*) calls, SUM(s.count) execs, SUM(s.self) self, SUM(s.duration) total, COUNT(DISTINCT s.trace_row) traces
    FROM spans s WHERE s.operation = ? AND ${ss.sql}${service ? ' AND s.service = ?' : ''} GROUP BY s.name, s.kind ORDER BY self DESC LIMIT 15`)
    .all(name, ...ss.args, ...svcArgs);
  const sampledTraces = db.prepare(`SELECT COUNT(*) n FROM traces WHERE kind = ? AND name = ? AND sampled = 1 AND ${s.sql}${svcCond}`).get(kind, name, ...s.args, ...svcArgs).n || 1;
  const errors = db.prepare(`SELECT fingerprint, class, MAX(message) message, COUNT(*) n, MIN(handled) handled FROM errors WHERE operation = ? AND ${s.sql}${svcCond} GROUP BY fingerprint ORDER BY n DESC LIMIT 10`)
    .all(name, ...s.args, ...svcArgs);
  return {
    name, kind, service, stats: { ...st, rpm: round(st.calls / ((w.to - w.from) / 60000), 2) }, statuses, histogram: hist,
    series: series(rows, w, kind), executions, total,
    breakdown: breakdown.map((b) => ({ ...b, self: round(b.self), total: round(b.total), perExec: round(b.execs / sampledTraces, 2), avgSelf: round(b.self / sampledTraces) })),
    errors,
  };
}

// ------------------------------------------------------------------ executions & traces

function rowToExecution(r) {
  const data = parse(r.data, {});
  return {
    id: r.id, traceId: r.trace_id, spanId: r.span_id, parentSpanId: r.parent_span_id, service: r.service, version: r.version,
    instance: r.instance, kind: r.kind, name: r.name, method: r.method, route: r.route, path: r.path, status: r.status,
    duration: r.duration, ts: r.ts, userId: r.user_id, failed: !!r.failed, errorClass: r.error_class, fingerprint: r.fingerprint,
    errorMessage: r.error_message, queue: r.queue, queueWait: r.queue_wait, attempt: r.attempt, sampled: !!r.sampled,
    tags: data.tags || null, capture: data.capture || null, spans: data.spans || [],
  };
}

/** Merge every service's part of a distributed trace into one waterfall relative to `base`. */
function mergeTrace(db, base) {
  const rows = db.prepare('SELECT * FROM traces WHERE trace_id = ? ORDER BY ts LIMIT 50').all(base.traceId);
  const spans = [];
  for (const r of rows) {
    const ex = r.id === base.id ? base : rowToExecution(r);
    const offset = ex.ts - base.ts;
    const list = ex.spans.length ? ex.spans : [{ id: ex.spanId, parentId: null, name: ex.name, kind: ex.kind === 'job' ? 'job' : 'request', start: 0, duration: ex.duration, self: ex.duration }];
    for (const s of list) {
      spans.push({
        ...s,
        start: s.start + offset,
        parentId: s.parentId || (ex.parentSpanId && rows.length > 1 ? ex.parentSpanId : null),
        service: ex.service,
        executionId: ex.id,
        root: !s.parentId,
        name: !s.parentId ? ex.name : s.name,
        error: !s.parentId && ex.failed ? (ex.errorMessage || `HTTP ${ex.status}`) : s.error,
      });
    }
  }
  const ids = new Set(spans.map((s) => s.id));
  for (const s of spans) if (s.parentId && !ids.has(s.parentId)) s.parentId = null;
  // A remote service's request is time the calling span spent waiting, not its own.
  const byId = new Map(spans.map((s) => [s.id, s]));
  for (const s of spans) {
    const p = s.parentId && byId.get(s.parentId);
    if (p && p.service !== s.service) p.self = Math.max(0, p.self - Math.min(s.duration, p.duration));
  }
  const t0 = Math.min(...spans.map((s) => s.start));
  for (const s of spans) s.start -= t0;
  return { spans, services: [...new Set(rows.map((r) => r.service))], executions: rows.map((r) => ({ id: r.id, service: r.service, name: r.name, ts: r.ts, duration: r.duration, status: r.status, failed: !!r.failed })) };
}

export function execution(db, id) {
  const r = db.prepare('SELECT * FROM traces WHERE id = ?').get(Number(id));
  if (!r) return null;
  const ex = rowToExecution(r);
  const merged = mergeTrace(db, ex);
  const errors = db.prepare('SELECT * FROM errors WHERE trace_id = ? ORDER BY ts LIMIT 20').all(ex.traceId).map(errorRow);
  const logs = db.prepare('SELECT * FROM logs WHERE trace_id = ? ORDER BY ts, id LIMIT 500').all(ex.traceId).map(logRow);
  const base = db.prepare('SELECT duration FROM traces WHERE kind = ? AND name = ? AND service = ? AND ts BETWEEN ? AND ?')
    .all(ex.kind, ex.name, ex.service, ex.ts - 86400e3, ex.ts + 3600e3).map((x) => x.duration).sort((a, b) => a - b);
  const rank = base.length ? round((base.filter((d) => d < ex.duration).length / base.length) * 100, 0) : null;
  const rt = ex.instance ? db.prepare('SELECT * FROM runtime WHERE instance = ? AND service = ? ORDER BY ABS(ts - ?) LIMIT 1').get(ex.instance, ex.service, ex.ts) : null;
  const rtBase = ex.instance ? db.prepare('SELECT AVG(cpu) cpu, AVG(el_p99) el, AVG(rss) rss FROM runtime WHERE instance = ? AND ts BETWEEN ? AND ?').get(ex.instance, ex.ts - 3600e3, ex.ts) : null;
  const issue = db.prepare("SELECT id, title, status FROM issues WHERE (source_type = 'execution' AND source_ref = ?) OR (source_type = 'error' AND source_ref = ?) LIMIT 1").get(String(ex.id), ex.fingerprint || '-');
  return {
    execution: ex,
    waterfall: merged,
    errors,
    logs,
    baseline: { samples: base.length, avg: round(avg(base)), p50: round(percentile(base, 50)), p95: round(percentile(base, 95)), slowerThanPct: rank },
    host: rt ? {
      cpu: round(rt.cpu), elP99: round(rt.el_p99), rss: rt.rss, elu: round(rt.elu), ts: rt.ts,
      baseline: rtBase ? { cpu: round(rtBase.cpu), elP99: round(rtBase.el), rss: rtBase.rss } : null,
    } : null,
    issue: issue || null,
    worthInvestigating: ex.failed || (rank != null && rank >= 95 && base.length >= 20) || errors.length > 0,
  };
}

export function traceById(db, traceId) {
  const r = db.prepare('SELECT * FROM traces WHERE trace_id = ? ORDER BY ts LIMIT 1').get(traceId);
  if (!r) return null;
  return execution(db, r.id);
}

export function traces(db, w, { q, failed, minDuration, kind, limit = 100 } = {}) {
  const s = scope(w);
  let where = s.sql;
  const args = [...s.args];
  if (kind) { where += ' AND kind = ?'; args.push(kind); }
  if (failed === '1' || failed === true) where += ' AND failed = 1';
  if (minDuration) { where += ' AND duration >= ?'; args.push(Number(minDuration)); }
  if (q) {
    const term = String(q).trim();
    if (/^[0-9a-f]{32}$/i.test(term)) { where += ' AND trace_id = ?'; args.push(term.toLowerCase()); } else { where += ' AND (name LIKE ? OR path LIKE ? OR user_id = ? OR error_message LIKE ?)'; args.push(`%${term}%`, `%${term}%`, term, `%${term}%`); }
  }
  const rows = db.prepare(`SELECT t.id, t.trace_id, t.service, t.kind, t.name, t.status, t.duration, t.ts, t.failed, t.user_id, t.error_message, t.sampled,
    (SELECT COUNT(*) FROM traces t2 WHERE t2.trace_id = t.trace_id) parts
    FROM traces t WHERE ${where.replace(/\bts\b/g, 't.ts').replace(/\bservice\b/g, 't.service')} ORDER BY t.ts DESC LIMIT ?`).all(...args, Number(limit));
  return rows;
}

// ------------------------------------------------------------------ errors

function errorRow(e) {
  return {
    id: e.id, ts: e.ts, service: e.service, version: e.version, instance: e.instance, traceId: e.trace_id, fingerprint: e.fingerprint,
    class: e.class, message: e.message, stack: e.stack, frames: parse(e.frames, []), handled: !!e.handled, httpStatus: e.http_status,
    operation: e.operation, kind: e.kind, userId: e.user_id, code: e.code,
  };
}

export function errorGroups(db, w, { handled = '0', status } = {}) {
  const s = scope(w, 'e');
  let cond = s.sql;
  if (handled === '0' || handled === '1') cond += ` AND e.handled = ${handled === '1' ? 1 : 0}`;
  const rows = db.prepare(`SELECT e.fingerprint, COUNT(*) n, COUNT(DISTINCT e.user_id) users, MAX(e.ts) last, MIN(e.ts) first_in_window,
      MAX(e.message) message, MAX(e.class) class, MAX(e.operation) operation, MAX(e.service) service, MIN(e.handled) handled,
      g.first_seen, g.first_version, g.status, g.count total
    FROM errors e LEFT JOIN error_groups g ON g.fingerprint = e.fingerprint WHERE ${cond}
    GROUP BY e.fingerprint ORDER BY n DESC LIMIT 200`).all(...s.args);
  const size = bucketFor(w.from, w.to, 24);
  const start = Math.floor(w.from / size) * size;
  const n = Math.ceil((w.to - start) / size);
  const sparkRows = db.prepare(`SELECT fingerprint, ((ts - ?) / ?) b, COUNT(*) c FROM errors e WHERE ${cond} GROUP BY fingerprint, b`).all(start, size, ...s.args);
  const sparks = new Map();
  for (const r of sparkRows) {
    if (!sparks.has(r.fingerprint)) sparks.set(r.fingerprint, new Array(n).fill(0));
    const i = Math.floor(r.b);
    if (i >= 0 && i < n) sparks.get(r.fingerprint)[i] = r.c;
  }
  return rows
    .filter((r) => !status || (r.status || 'open') === status)
    .map((r) => ({
      fingerprint: r.fingerprint, class: r.class, message: r.message, operation: r.operation, service: r.service, count: r.n,
      users: r.users, lastSeen: r.last, firstSeen: r.first_seen, firstVersion: r.first_version, status: r.status || 'open',
      handled: !!r.handled, total: r.total, isNew: r.first_seen >= w.from, spark: sparks.get(r.fingerprint) || [],
    }));
}

export function errorGroup(db, w, fp) {
  const g = db.prepare('SELECT * FROM error_groups WHERE fingerprint = ?').get(fp);
  if (!g) return null;
  const s = scope(w);
  const rows = db.prepare(`SELECT ts, 1 failed, 0 duration, 500 status FROM errors WHERE fingerprint = ? AND ${s.sql}`).all(fp, ...s.args);
  const latest = db.prepare('SELECT * FROM errors WHERE fingerprint = ? ORDER BY ts DESC LIMIT 1').get(fp);
  const occ = db.prepare(`SELECT e.id, e.ts, e.service, e.version, e.instance, e.trace_id, e.user_id, e.operation, e.http_status, e.message,
      (SELECT t.id FROM traces t WHERE t.trace_id = e.trace_id ORDER BY t.ts LIMIT 1) execution_id
    FROM errors e WHERE fingerprint = ? AND ${s.sql.replace(/\bts\b/g, 'e.ts').replace(/\bservice\b/g, 'e.service')} ORDER BY e.ts DESC LIMIT 50`).all(fp, ...s.args);
  const versions = db.prepare(`SELECT version, COUNT(*) n, MIN(ts) first, MAX(ts) last FROM errors WHERE fingerprint = ? GROUP BY version ORDER BY first`).all(fp);
  const ops = db.prepare(`SELECT operation, COUNT(*) n FROM errors WHERE fingerprint = ? AND ${s.sql} GROUP BY operation ORDER BY n DESC LIMIT 10`).all(fp, ...s.args);
  const users = db.prepare(`SELECT user_id, COUNT(*) n FROM errors WHERE fingerprint = ? AND user_id IS NOT NULL AND ${s.sql} GROUP BY user_id ORDER BY n DESC LIMIT 20`).all(fp, ...s.args);
  const issues = db.prepare("SELECT id, title, status, severity FROM issues WHERE source_type = 'error' AND source_ref = ?").all(fp);
  const ser = series(rows, w);
  return {
    group: {
      fingerprint: g.fingerprint, class: g.class, message: g.message, service: g.service, operation: g.operation, firstSeen: g.first_seen,
      lastSeen: g.last_seen, count: g.count, firstVersion: g.first_version, status: g.status, handled: !!g.handled, resolvedAt: g.resolved_at,
    },
    windowCount: rows.length,
    series: { bucketMs: ser.bucketMs, points: ser.points.map((p) => ({ t: p.t, count: p.count })) },
    latest: latest ? errorRow(latest) : null,
    occurrences: occ,
    versions, operations: ops, users, issues,
  };
}

export function errorTrend(db, w, fp) {
  const half = (w.from + w.to) / 2;
  const cond = fp ? 'fingerprint = ? AND ' : '';
  const a = fp ? [fp] : [];
  const first = db.prepare(`SELECT COUNT(*) n FROM errors WHERE ${cond}handled = 0 AND ts >= ? AND ts < ?`).get(...a, w.from, half).n;
  const second = db.prepare(`SELECT COUNT(*) n FROM errors WHERE ${cond}handled = 0 AND ts >= ? AND ts <= ?`).get(...a, half, w.to).n;
  let direction = 'flat';
  if (second > first * 1.5 && second - first >= 3) direction = 'growing';
  else if (second < first * 0.5 && first - second >= 3) direction = 'decaying';
  if (first + second === 0) direction = 'none';
  return { firstHalf: first, secondHalf: second, direction };
}

// ------------------------------------------------------------------ logs

function logRow(l) {
  return { id: l.id, ts: l.ts, service: l.service, instance: l.instance, level: l.level, message: l.message, logger: l.logger, traceId: l.trace_id, spanId: l.span_id, attrs: parse(l.attrs) };
}

export function logs(db, w, { level, q, traceId, before, limit = 200 } = {}) {
  const s = scope(w);
  let where = s.sql;
  const args = [...s.args];
  if (level) {
    const levels = String(level).split(',').filter(Boolean);
    where += ` AND level IN (${levels.map(() => '?').join(',')})`;
    args.push(...levels);
  }
  if (q) { where += ' AND message LIKE ?'; args.push(`%${q}%`); }
  if (traceId) { where += ' AND trace_id = ?'; args.push(traceId); }
  if (before) { where += ' AND id < ?'; args.push(Number(before)); }
  const rows = db.prepare(`SELECT * FROM logs WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ?`).all(...args, Math.min(1000, Number(limit)));
  const execMap = new Map();
  const ids = [...new Set(rows.map((r) => r.trace_id).filter(Boolean))];
  if (ids.length) {
    for (const r of db.prepare(`SELECT trace_id, MIN(id) id FROM traces WHERE trace_id IN (${ids.map(() => '?').join(',')}) GROUP BY trace_id`).all(...ids)) execMap.set(r.trace_id, r.id);
  }
  const hist = db.prepare(`SELECT level, ts FROM logs WHERE ${s.sql}`).all(...s.args);
  const ser = (() => {
    const size = bucketFor(w.from, w.to);
    const start = Math.floor(w.from / size) * size;
    const n = Math.ceil((w.to - start) / size);
    const pts = Array.from({ length: n }, (_, i) => ({ t: start + i * size, debug: 0, info: 0, warn: 0, error: 0 }));
    for (const r of hist) { const i = Math.floor((r.ts - start) / size); if (i >= 0 && i < n) { const k = r.level === 'fatal' ? 'error' : r.level === 'trace' ? 'debug' : r.level; if (k in pts[i]) pts[i][k]++; } }
    return pts;
  })();
  return { logs: rows.map((r) => ({ ...logRow(r), executionId: execMap.get(r.trace_id) || null })), series: ser };
}

// ------------------------------------------------------------------ functions, queries, outbound

export function functions(db, w) {
  const s = scope(w);
  const rows = db.prepare(`SELECT service, name, kind, SUM(count) calls, SUM(duration) total, SUM(self) self, MAX(duration) max, SUM(error) errors, COUNT(DISTINCT trace_row) traces
    FROM spans WHERE kind IN ('function','handler','middleware','custom') AND ${s.sql} GROUP BY service, name, kind ORDER BY self DESC LIMIT 300`).all(...s.args);
  const allSelf = db.prepare(`SELECT SUM(self) v FROM spans WHERE ${s.sql}`).get(...s.args).v || 1;
  return rows.map((r) => ({
    service: r.service, name: r.name, kind: r.kind, calls: r.calls, errors: r.errors, total: round(r.total), self: round(r.self),
    avgTotal: round(r.total / r.calls), avgSelf: round(r.self / r.calls), max: round(r.max), share: round((r.self / allSelf) * 100, 1), traces: r.traces,
  }));
}

export function queries(db, w) {
  const s = scope(w);
  const rows = db.prepare(`SELECT service, system, name, statement, count, duration, trace_row FROM spans WHERE kind = 'db' AND ${s.sql}`).all(...s.args);
  const g = new Map();
  for (const r of rows) {
    const k = `${r.service}\u0000${r.system}\u0000${r.statement || r.name}`;
    if (!g.has(k)) g.set(k, { service: r.service, system: r.system, name: r.name, statement: r.statement || r.name, d: [], calls: 0, perTrace: new Map() });
    const x = g.get(k);
    x.calls += r.count || 1;
    x.d.push(r.duration / (r.count || 1));
    x.perTrace.set(r.trace_row, (x.perTrace.get(r.trace_row) || 0) + (r.count || 1));
  }
  return [...g.values()].map((x) => {
    x.d.sort((a, b) => a - b);
    const per = [...x.perTrace.values()];
    return {
      service: x.service, system: x.system, name: x.name, statement: x.statement, calls: x.calls, avg: round(avg(x.d)), p95: round(percentile(x.d, 95)),
      total: round(x.d.reduce((a, b) => a + b, 0) * (x.calls / x.d.length), 0), traces: per.length, perRequest: round(avg(per), 1), maxPerRequest: Math.max(...per),
      nPlusOne: Math.max(...per) >= 10,
    };
  }).sort((a, b) => b.total - a.total).slice(0, 200);
}

export function outbound(db, w) {
  const s = scope(w);
  const rows = db.prepare(`SELECT service, host, name, duration, error FROM spans WHERE kind = 'http' AND ${s.sql}`).all(...s.args);
  const g = new Map();
  for (const r of rows) {
    const k = `${r.service}\u0000${r.host || r.name}`;
    if (!g.has(k)) g.set(k, { service: r.service, host: r.host || r.name, d: [], errors: 0 });
    const x = g.get(k); x.d.push(r.duration); x.errors += r.error;
  }
  return [...g.values()].map((x) => { x.d.sort((a, b) => a - b); return { service: x.service, host: x.host, calls: x.d.length, errors: x.errors, avg: round(avg(x.d)), p95: round(percentile(x.d, 95)) }; })
    .sort((a, b) => b.calls - a.calls);
}

// ------------------------------------------------------------------ users

export function users(db, w, { groupBy } = {}) {
  const s = scope(w);
  const rows = db.prepare(`SELECT user_id, COUNT(*) calls, SUM(failed) failed, AVG(duration) avg, MAX(ts) last, MIN(ts) first, COUNT(DISTINCT name) ops
    FROM traces WHERE user_id IS NOT NULL AND ${s.sql} GROUP BY user_id ORDER BY calls DESC LIMIT 500`).all(...s.args);
  const list = rows.map((r) => ({ userId: r.user_id, calls: r.calls, failed: r.failed, failureRate: round((r.failed / r.calls) * 100), avg: round(r.avg), lastSeen: r.last, firstSeen: r.first, operations: r.ops }));
  if (groupBy !== 'customer') return list;
  const g = new Map();
  for (const u of list) {
    const domain = u.userId.includes('@') ? u.userId.split('@')[1] : '(no domain)';
    if (!g.has(domain)) g.set(domain, { customer: domain, users: 0, calls: 0, failed: 0, lastSeen: 0 });
    const x = g.get(domain); x.users++; x.calls += u.calls; x.failed += u.failed; x.lastSeen = Math.max(x.lastSeen, u.lastSeen);
  }
  return [...g.values()].map((x) => ({ ...x, failureRate: round((x.failed / x.calls) * 100) })).sort((a, b) => b.calls - a.calls);
}

export function user(db, w, id) {
  const s = scope(w);
  const actions = db.prepare(`SELECT id, ts, name, kind, status, duration, failed, error_message, trace_id FROM traces WHERE user_id = ? AND ${s.sql} ORDER BY ts DESC LIMIT 300`).all(id, ...s.args);
  const ops = db.prepare(`SELECT name, COUNT(*) calls, SUM(failed) failed, AVG(duration) avg FROM traces WHERE user_id = ? AND ${s.sql} GROUP BY name ORDER BY calls DESC`).all(id, ...s.args);
  const errors = db.prepare(`SELECT fingerprint, class, MAX(message) message, COUNT(*) n FROM errors WHERE user_id = ? AND ${s.sql} GROUP BY fingerprint ORDER BY n DESC`).all(id, ...s.args);
  // Paths: consecutive action transitions
  const chron = [...actions].reverse();
  const paths = new Map();
  for (let i = 1; i < chron.length; i++) {
    if (chron[i].ts - chron[i - 1].ts > 30 * 60e3) continue;
    const k = `${chron[i - 1].name} → ${chron[i].name}`;
    paths.set(k, (paths.get(k) || 0) + 1);
  }
  return {
    userId: id, actions, operations: ops.map((o) => ({ ...o, avg: round(o.avg) })), errors,
    paths: [...paths.entries()].map(([path, n]) => ({ path, n })).sort((a, b) => b.n - a.n).slice(0, 15),
  };
}

// ------------------------------------------------------------------ runtime & metrics

export function runtime(db, w) {
  const s = scope(w);
  const rows = db.prepare(`SELECT * FROM runtime WHERE ${s.sql} ORDER BY ts`).all(...s.args);
  const size = bucketFor(w.from, w.to, 90);
  const inst = new Map();
  for (const r of rows) {
    const k = `${r.service}\u0000${r.instance}`;
    if (!inst.has(k)) inst.set(k, { service: r.service, instance: r.instance, buckets: new Map() });
    const b = Math.floor(r.ts / size) * size;
    const m = inst.get(k).buckets;
    if (!m.has(b)) m.set(b, []);
    m.get(b).push(r);
  }
  const pick = (arr, f) => avg(arr.map(f).filter((v) => v != null));
  return [...inst.values()].map((i) => ({
    service: i.service,
    instance: i.instance,
    points: [...i.buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, arr]) => ({
      t, cpu: round(pick(arr, (x) => x.cpu)), rss: round(pick(arr, (x) => x.rss) / 1048576, 1), heapUsed: round(pick(arr, (x) => x.heap_used) / 1048576, 1),
      heapTotal: round(pick(arr, (x) => x.heap_total) / 1048576, 1), elP50: round(pick(arr, (x) => x.el_p50)), elP99: round(pick(arr, (x) => x.el_p99)),
      elMax: round(Math.max(...arr.map((x) => x.el_max || 0))), elu: round(pick(arr, (x) => x.elu)), gcMs: round(arr.reduce((n, x) => n + (x.gc_ms || 0), 0)),
      gcCount: arr.reduce((n, x) => n + (x.gc_count || 0), 0), inflight: round(pick(arr, (x) => x.inflight), 1), handles: round(pick(arr, (x) => x.handles), 0),
    })),
  }));
}

/** Operations running around a spike, ranked by how far they deviate from their own baseline. */
export function runtimeSpike(db, { service, instance, ts, windowMs = 60000 }) {
  const near = db.prepare(`SELECT name, duration FROM traces WHERE service = ? ${instance ? 'AND instance = ?' : ''} AND ts BETWEEN ? AND ?`)
    .all(...[service, ...(instance ? [instance] : []), ts - windowMs, ts + windowMs]);
  const base = db.prepare(`SELECT name, AVG(duration) avg, COUNT(*) n FROM traces WHERE service = ? AND ts BETWEEN ? AND ? GROUP BY name`).all(service, ts - 6 * 3600e3, ts - windowMs);
  const bmap = new Map(base.map((b) => [b.name, b]));
  const g = new Map();
  for (const r of near) { if (!g.has(r.name)) g.set(r.name, []); g.get(r.name).push(r.duration); }
  const baseRate = new Map(base.map((b) => [b.name, b.n / ((6 * 3600e3 - windowMs) / (2 * windowMs))]));
  return [...g.entries()].map(([name, d]) => {
    const b = bmap.get(name);
    const a = avg(d);
    return { name, calls: d.length, avg: round(a), baselineAvg: b ? round(b.avg) : null, latencyX: b ? round(a / b.avg, 2) : null, volumeX: baseRate.get(name) ? round(d.length / baseRate.get(name), 2) : null };
  }).map((x) => ({ ...x, score: (x.latencyX || 1) * Math.sqrt(x.volumeX || 1) })).sort((a, b) => b.score - a.score).slice(0, 12);
}

export function metricsList(db, w) {
  const s = scope(w);
  return db.prepare(`SELECT name, type, labels, service, COUNT(*) points, SUM(count) count, AVG(value) avg, MAX(ts) last FROM metrics WHERE ${s.sql} GROUP BY name, labels, service ORDER BY name`).all(...s.args)
    .map((r) => ({ ...r, labels: parse(r.labels, {}), avg: round(r.avg) }));
}

export function metricSeries(db, w, name) {
  const s = scope(w);
  const rows = db.prepare(`SELECT ts, type, labels, value, count, sum FROM metrics WHERE name = ? AND ${s.sql} ORDER BY ts`).all(name, ...s.args);
  const size = bucketFor(w.from, w.to);
  const series = new Map();
  for (const r of rows) {
    const lk = r.labels || '{}';
    if (!series.has(lk)) series.set(lk, { labels: parse(lk, {}), type: r.type, b: new Map() });
    const b = Math.floor(r.ts / size) * size;
    const m = series.get(lk).b;
    if (!m.has(b)) m.set(b, { sum: 0, n: 0, last: 0, cnt: 0 });
    const x = m.get(b);
    x.sum += r.type === 'summary' ? r.sum || 0 : r.value || 0; x.n++; x.last = r.value; x.cnt += r.count || 0;
  }
  return {
    name, bucketMs: size,
    series: [...series.values()].map((s2) => ({
      labels: s2.labels, type: s2.type,
      points: [...s2.b.entries()].sort((a, b) => a[0] - b[0]).map(([t, x]) => ({
        t, value: round(s2.type === 'counter' ? x.sum : s2.type === 'gauge' ? x.last : (x.cnt ? x.sum / x.cnt : null)),
      })),
    })),
  };
}

// ------------------------------------------------------------------ releases

function twoPropZ(f1, n1, f2, n2) {
  if (!n1 || !n2) return 0;
  const p = (f1 + f2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  return se ? (f2 / n2 - f1 / n1) / se : 0;
}

function versionStats(db, service, version) {
  const rows = db.prepare("SELECT name, duration, status, failed, ts FROM traces WHERE service = ? AND version IS ? AND kind = 'http'").all(service, version);
  const d = rows.map((r) => r.duration).sort((a, b) => a - b);
  const s5 = rows.filter((r) => r.status >= 500).length;
  const first = rows.length ? Math.min(...rows.map((r) => r.ts)) : null;
  const last = rows.length ? Math.max(...rows.map((r) => r.ts)) : null;
  const routes = new Map();
  for (const r of rows) routes.set(r.name, (routes.get(r.name) || 0) + 1);
  return { requests: rows.length, s5xx: s5, errorRate: rows.length ? round((s5 / rows.length) * 100, 2) : 0, p95: round(percentile(d, 95)), avg: round(avg(d)), first, last,
    rpm: first && last && last > first ? round(rows.length / ((last - first) / 60000), 2) : null, routes };
}

function spanProfile(db, service, version) {
  const traces = db.prepare('SELECT COUNT(*) n FROM traces WHERE service = ? AND version IS ? AND sampled = 1').get(service, version).n || 1;
  const rows = db.prepare('SELECT kind, name, statement, host, SUM(count) calls, SUM(self) self FROM spans WHERE service = ? AND version IS ? GROUP BY kind, name, statement, host').all(service, version);
  const m = new Map();
  for (const r of rows) {
    const key = r.kind === 'db' ? `query|${r.statement || r.name}` : r.kind === 'http' ? `outbound|${r.host || r.name}` : `method|${r.name}`;
    const x = m.get(key) || { calls: 0, self: 0 };
    x.calls += r.calls; x.self += r.self;
    m.set(key, x);
  }
  for (const x of m.values()) { x.perReq = x.calls / traces; x.selfPerCall = x.self / Math.max(1, x.calls); }
  return { traces, m };
}

const verdictCache = new Map();
export function releaseVerdict(db, service, version) {
  const key = `${service}|${version}|${Math.floor(Date.now() / 60000)}`;
  if (verdictCache.has(key)) return verdictCache.get(key);
  if (verdictCache.size > 200) verdictCache.clear();
  const out = computeVerdict(db, service, version);
  verdictCache.set(key, out);
  return out;
}

function computeVerdict(db, service, version) {
  const versions = db.prepare("SELECT version, MIN(ts) first FROM traces WHERE service = ? AND version IS NOT NULL AND kind = 'http' GROUP BY version ORDER BY first").all(service);
  const idx = versions.findIndex((v) => v.version === version);
  if (idx < 0) return null;
  const cur = versionStats(db, service, version);
  const prevV = idx > 0 ? versions[idx - 1].version : null;
  const newErrors = db.prepare('SELECT fingerprint, class, message, count FROM error_groups WHERE service = ? AND first_version = ? AND handled = 0 ORDER BY count DESC LIMIT 20').all(service, version);
  const base = { service, version, previous: prevV, stats: { ...cur, routes: undefined }, newErrors };
  if (!prevV) return { ...base, verdict: 'baseline', summary: 'First release seen for this service; nothing to compare against.', changes: [], evidence: [] };
  const prev = versionStats(db, service, prevV);
  if (cur.requests < 50 || prev.requests < 50) return { ...base, previousStats: { ...prev, routes: undefined }, verdict: 'not_enough_data', summary: `Too few requests to judge (${cur.requests} vs ${prev.requests}; need 50 each).`, changes: [], evidence: [] };
  const z = twoPropZ(prev.s5xx, prev.requests, cur.s5xx, cur.requests);
  const evidence = [];
  const quiet = [...prev.routes.entries()].filter(([r, n]) => n >= 20 && !cur.routes.has(r)).map(([r]) => r);
  if (newErrors.length) evidence.push({ type: 'new_errors', text: `${newErrors.length} new error group(s) first seen in ${version}` });
  if (quiet.length) evidence.push({ type: 'quiet_routes', text: `Routes that stopped after the boundary: ${quiet.slice(0, 5).join(', ')}` });
  if (prev.p95 && cur.p95 && cur.p95 > prev.p95 * 1.3 && cur.p95 - prev.p95 > 20) evidence.push({ type: 'latency', text: `p95 rose from ${prev.p95}ms to ${cur.p95}ms` });

  // What changed in the code: queries, outbound calls and methods per request.
  const a = spanProfile(db, service, prevV);
  const b = spanProfile(db, service, version);
  const changes = [];
  const keys = new Set([...a.m.keys(), ...b.m.keys()]);
  for (const k of keys) {
    const [type, label] = [k.slice(0, k.indexOf('|')), k.slice(k.indexOf('|') + 1)];
    const x = a.m.get(k); const y = b.m.get(k);
    if (!x && y && y.calls >= 5) changes.push({ type, label, change: 'new', perRequest: round(y.perReq, 2) });
    else if (x && !y && x.calls >= 5) changes.push({ type, label, change: 'gone', perRequest: round(x.perReq, 2) });
    else if (x && y && x.calls >= 5 && y.calls >= 5) {
      const freq = y.perReq / x.perReq;
      const slow = y.selfPerCall / Math.max(0.01, x.selfPerCall);
      if (freq >= 2) changes.push({ type, label, change: 'more_frequent', multiplier: round(freq, 1), perRequest: round(y.perReq, 2) });
      else if (freq <= 0.5) changes.push({ type, label, change: 'less_frequent', multiplier: round(freq, 1), perRequest: round(y.perReq, 2) });
      if (slow >= 2 && y.selfPerCall > 1) changes.push({ type, label, change: 'slower', multiplier: round(slow, 1), selfMs: round(y.selfPerCall, 2) });
    }
  }
  if (changes.some((c) => c.type === 'outbound' && c.change === 'new')) evidence.push({ type: 'outbound', text: 'New outbound hosts called' });

  let verdict = 'clean';
  let summary = `5xx rate ${prev.errorRate}% → ${cur.errorRate}%, p95 ${prev.p95}ms → ${cur.p95}ms; no new error groups or behaviour changes beyond noise.`;
  if (z > 2.5 && cur.errorRate - prev.errorRate > 0.3) {
    verdict = 'regression';
    summary = `5xx errors rose across the release boundary: ${prev.errorRate}% (${prev.s5xx}/${prev.requests}) → ${cur.errorRate}% (${cur.s5xx}/${cur.requests}), z=${round(z, 1)}.`;
  } else if (evidence.length || changes.some((c) => c.change === 'new' || c.change === 'more_frequent' || c.change === 'slower')) {
    verdict = 'changed';
    summary = `No rise in 5xx (${prev.errorRate}% → ${cur.errorRate}%), but behaviour changed: ${evidence.map((e) => e.text).join('; ') || 'calls in the code path moved beyond noise'}.`;
  }
  return { ...base, previousStats: { ...prev, routes: undefined }, verdict, summary, evidence, changes: changes.slice(0, 40), z: round(z, 2) };
}

export function releases(db, w) {
  const services = db.prepare('SELECT DISTINCT service FROM traces WHERE version IS NOT NULL' + (w.service ? ' AND service = ?' : '')).all(...(w.service ? [w.service] : []));
  const out = [];
  for (const { service } of services) {
    const versions = db.prepare("SELECT version, MIN(ts) first, MAX(ts) last, COUNT(*) n FROM traces WHERE service = ? AND version IS NOT NULL AND kind = 'http' GROUP BY version ORDER BY first DESC LIMIT 15").all(service);
    for (const v of versions) {
      const verdict = releaseVerdict(db, service, v.version);
      out.push({ service, version: v.version, first: v.first, last: v.last, requests: v.n, verdict: verdict.verdict, summary: verdict.summary, stats: verdict.stats, previous: verdict.previous, newErrors: verdict.newErrors.length });
    }
  }
  return out.sort((a, b) => b.first - a.first);
}

// ------------------------------------------------------------------ service map

export function serviceMap(db, w) {
  const s = scope(w);
  const st = scope(w, 't');
  const nodes = new Map();
  const edges = new Map();
  const node = (id, type, label, extra = {}) => { if (!nodes.has(id)) nodes.set(id, { id, type, label, calls: 0, errors: 0, d: [], ...extra }); return nodes.get(id); };
  const edge = (from, to, kind) => { const k = `${from}->${to}`; if (!edges.has(k)) edges.set(k, { from, to, kind, calls: 0, errors: 0, d: [] }); return edges.get(k); };

  for (const r of db.prepare(`SELECT service, kind, queue, COUNT(*) n, SUM(failed) f, AVG(duration) a FROM traces WHERE ${s.sql} GROUP BY service, kind, queue`).all(...s.args)) {
    const n = node(`svc:${r.service}`, 'service', r.service);
    n.calls += r.n; n.errors += r.f; n.d.push(r.a);
    if (r.kind === 'job') {
      const q = node(`queue:${r.queue || 'default'}`, 'queue', r.queue || 'default');
      q.calls += r.n; q.errors += r.f;
      const e = edge(q.id, n.id, 'consume'); e.calls += r.n; e.errors += r.f; e.d.push(r.a);
    }
  }
  // service -> service from distributed parent spans
  const linkedHosts = new Set();
  for (const r of db.prepare(`SELECT s.service src, t.service dst, s.host host, COUNT(*) n, SUM(t.failed) f, AVG(t.duration) a FROM traces t JOIN spans s ON s.span_id = t.parent_span_id
      WHERE t.parent_span_id IS NOT NULL AND ${st.sql} GROUP BY s.service, t.service, s.host`).all(...st.args)) {
    if (r.src === r.dst) continue;
    const e = edge(`svc:${r.src}`, `svc:${r.dst}`, 'http'); e.calls += r.n; e.errors += r.f; e.d.push(r.a);
    if (r.host) linkedHosts.add(`${r.src}|${r.host}`);
  }
  for (const r of db.prepare(`SELECT service, kind, system, host, SUM(count) n, SUM(error) f, AVG(duration) a FROM spans WHERE kind IN ('db','http') AND ${s.sql} GROUP BY service, kind, system, host`).all(...s.args)) {
    if (r.kind === 'db') {
      const id = `db:${r.service}:${r.system}`;
      const n = node(id, 'database', r.system || 'db', { owner: r.service }); n.calls += r.n; n.errors += r.f;
      const e = edge(`svc:${r.service}`, id, 'db'); e.calls += r.n; e.errors += r.f; e.d.push(r.a);
    } else {
      if (linkedHosts.has(`${r.service}|${r.host}`)) continue;
      const id = `ext:${r.host}`;
      const n = node(id, 'external', r.host || 'external'); n.calls += r.n; n.errors += r.f;
      const e = edge(`svc:${r.service}`, id, 'http'); e.calls += r.n; e.errors += r.f; e.d.push(r.a);
    }
  }
  // keep 8 busiest external hosts per service
  const ext = [...edges.values()].filter((e) => e.to.startsWith('ext:'));
  const keepExt = new Set();
  const bySvc = new Map();
  for (const e of ext) { if (!bySvc.has(e.from)) bySvc.set(e.from, []); bySvc.get(e.from).push(e); }
  for (const list of bySvc.values()) list.sort((a, b) => b.calls - a.calls).slice(0, 8).forEach((e) => keepExt.add(e.to));
  for (const [id] of nodes) if (id.startsWith('ext:') && !keepExt.has(id)) nodes.delete(id);
  const fin = (x) => ({ ...x, d: undefined, avg: round(avg(x.d || [])), errorRate: x.calls ? round((x.errors / x.calls) * 100, 2) : 0 });
  return { nodes: [...nodes.values()].map(fin), edges: [...edges.values()].filter((e) => nodes.has(e.from) && nodes.has(e.to)).map(fin) };
}

// ------------------------------------------------------------------ agent prompt

export function agentPrompt(db, id) {
  const ex = execution(db, id);
  if (!ex) return null;
  const e = ex.execution;
  const err = ex.errors.find((x) => !x.handled) || ex.errors[0];
  const lines = [];
  lines.push(`# Investigate: ${e.name} (${e.service}${e.version ? `@${e.version}` : ''})`);
  lines.push('');
  lines.push('You are debugging a production issue reported by Tracebeam. Find the root cause and propose a minimal diff with tests.');
  lines.push('');
  lines.push('## Context');
  lines.push(`- Operation: \`${e.name}\` (${e.kind})`);
  lines.push(`- When: ${new Date(e.ts).toISOString()}`);
  lines.push(`- Status: ${e.status ?? 'n/a'}${e.failed ? ' (failed)' : ''}`);
  lines.push(`- Duration: ${e.duration.toFixed(1)}ms (route avg ${ex.baseline.avg ?? '?'}ms, p95 ${ex.baseline.p95 ?? '?'}ms; slower than ${ex.baseline.slowerThanPct ?? '?'}% of calls)`);
  if (e.userId) lines.push(`- User: ${e.userId}`);
  lines.push(`- Trace id: ${e.traceId}`);
  if (err) {
    lines.push('', '## Error', `\`${err.class}: ${err.message}\``, '');
    const app = (err.frames || []).filter((f) => f.inApp).slice(0, 5);
    for (const f of app) {
      lines.push(`- at ${f.fn} (${f.rel}:${f.line})`);
      if (f.context) {
        lines.push('```js');
        f.context.lines.forEach((l, i) => lines.push(`${f.context.start + i === f.line ? '>' : ' '} ${String(f.context.start + i).padStart(4)} | ${l}`));
        lines.push('```');
      }
    }
  }
  const top = [...ex.waterfall.spans].filter((s) => !s.root).sort((a, b) => b.self - a.self).slice(0, 8);
  if (top.length) {
    lines.push('', '## Top spans by self time');
    for (const s of top) lines.push(`- ${s.name} [${s.kind}] self ${s.self.toFixed(1)}ms / total ${s.duration.toFixed(1)}ms${s.count > 1 ? ` ×${s.count}` : ''}${s.attrs && s.attrs.statement ? ` — \`${s.attrs.statement.slice(0, 160)}\`` : ''}${s.error ? ` — error: ${s.error}` : ''}`);
  }
  const logs = [...ex.logs].sort((a, b) => (b.level === 'error') - (a.level === 'error')).slice(0, 40);
  if (logs.length) {
    lines.push('', '## Logs (errors first)', '```');
    for (const l of logs) lines.push(`${new Date(l.ts).toISOString()} ${l.level.toUpperCase()} ${l.message.slice(0, 300)}`);
    lines.push('```');
  }
  lines.push('', '## Task', '1. Explain the root cause, citing the spans/logs/source above.', '2. Propose a diff that fixes it.', '3. Add or update tests that would have caught it.');
  return lines.join('\n');
}
