import { percentile } from './queries.js';

export const RULE_TYPES = {
  error_rate: { label: 'Request error rate (5xx %)', unit: '%', family: 'Request' },
  p95_latency: { label: 'Request p95 latency', unit: 'ms', family: 'Request' },
  avg_latency: { label: 'Request average latency', unit: 'ms', family: 'Request' },
  throughput: { label: 'Request throughput', unit: 'rpm', family: 'Request' },
  job_failure_rate: { label: 'Job failure rate', unit: '%', family: 'Job' },
  job_queue_wait: { label: 'Job p95 queue wait', unit: 'ms', family: 'Job' },
  silence: { label: 'Telemetry silence', unit: 'min', family: 'Absence' },
  job_silence: { label: 'Job silence', unit: 'min', family: 'Absence' },
  log_pattern: { label: 'Matching log lines', unit: 'lines', family: 'Logs' },
  new_error_group: { label: 'New error group', unit: '', family: 'Errors' },
  event_loop_delay: { label: 'Event loop delay p99', unit: 'ms', family: 'Runtime' },
  memory: { label: 'Memory (RSS)', unit: 'MB', family: 'Runtime' },
  cpu: { label: 'CPU', unit: '%', family: 'Runtime' },
  custom_metric: { label: 'Custom metric', unit: '', family: 'Custom' },
};

const parse = (s, fb) => { try { return JSON.parse(s); } catch { return fb; } };

function scopeSql(p) {
  const cond = [];
  const args = [];
  if (p.service) { cond.push('service = ?'); args.push(p.service); }
  if (p.route) { cond.push('name = ?'); args.push(p.route); }
  return { sql: cond.length ? ` AND ${cond.join(' AND ')}` : '', args };
}

/** Compute the rule's metric for the window ending at `to`. Returns { value, n } or null if no data. */
function measure(db, type, p, to) {
  const windowMs = (Number(p.windowMin) || 10) * 60000;
  const from = to - windowMs;
  const sc = scopeSql(p);
  switch (type) {
    case 'error_rate': {
      const r = db.prepare(`SELECT COUNT(*) n, SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END) f FROM traces WHERE kind = 'http' AND ts > ? AND ts <= ?${sc.sql}`).get(from, to, ...sc.args);
      return { value: r.n ? (r.f / r.n) * 100 : 0, n: r.n, extra: r.f };
    }
    case 'p95_latency':
    case 'avg_latency': {
      const d = db.prepare(`SELECT duration FROM traces WHERE kind = 'http' AND ts > ? AND ts <= ?${sc.sql}`).all(from, to, ...sc.args).map((x) => x.duration).sort((a, b) => a - b);
      if (!d.length) return { value: 0, n: 0 };
      return { value: type === 'p95_latency' ? percentile(d, 95) : d.reduce((a, b) => a + b, 0) / d.length, n: d.length };
    }
    case 'throughput': {
      const r = db.prepare(`SELECT COUNT(*) n FROM traces WHERE kind = 'http' AND ts > ? AND ts <= ?${sc.sql}`).get(from, to, ...sc.args);
      return { value: r.n / (windowMs / 60000), n: r.n };
    }
    case 'job_failure_rate': {
      const r = db.prepare(`SELECT COUNT(*) n, SUM(failed) f FROM traces WHERE kind = 'job' AND ts > ? AND ts <= ?${sc.sql}`).get(from, to, ...sc.args);
      return { value: r.n ? (r.f / r.n) * 100 : 0, n: r.n };
    }
    case 'job_queue_wait': {
      const d = db.prepare(`SELECT queue_wait FROM traces WHERE kind = 'job' AND queue_wait IS NOT NULL AND ts > ? AND ts <= ?${sc.sql}`).all(from, to, ...sc.args).map((x) => x.queue_wait).sort((a, b) => a - b);
      return { value: percentile(d, 95) || 0, n: d.length };
    }
    case 'silence':
    case 'job_silence': {
      const kind = type === 'job_silence' ? " AND kind = 'job'" : '';
      const svc = p.service ? ' AND service = ?' : '';
      const args = p.service ? [p.service] : [];
      if (p.route) { args.push(p.route); }
      const ever = db.prepare(`SELECT MAX(ts) last FROM traces WHERE 1=1${kind}${svc}${p.route ? ' AND name = ?' : ''}`).get(...args);
      if (!ever.last) return null; // never reported: silence never fires
      return { value: (to - ever.last) / 60000, n: 1 };
    }
    case 'log_pattern': {
      const cond = [];
      const args = [from, to];
      if (p.service) { cond.push('service = ?'); args.push(p.service); }
      if (p.levels && p.levels.length) { cond.push(`level IN (${p.levels.map(() => '?').join(',')})`); args.push(...p.levels); }
      if (p.logger) { cond.push('logger = ?'); args.push(p.logger); }
      if (p.pattern) { cond.push('message LIKE ?'); args.push(`%${p.pattern}%`); }
      const r = db.prepare(`SELECT COUNT(*) n FROM logs WHERE ts > ? AND ts <= ?${cond.length ? ` AND ${cond.join(' AND ')}` : ''}`).get(...args);
      return { value: r.n, n: r.n };
    }
    case 'event_loop_delay':
    case 'memory':
    case 'cpu': {
      const col = type === 'event_loop_delay' ? 'el_p99' : type === 'memory' ? 'rss / 1048576.0' : 'cpu';
      const svc = p.service ? ' AND service = ?' : '';
      const r = db.prepare(`SELECT MAX(v) v, COUNT(*) n FROM (SELECT instance, AVG(${col}) v, COUNT(*) c FROM runtime WHERE ts > ? AND ts <= ?${svc} GROUP BY instance)`).get(from, to, ...(p.service ? [p.service] : []));
      return r.v == null ? { value: 0, n: 0 } : { value: r.v, n: r.n };
    }
    case 'custom_metric': {
      if (!p.metric) return null;
      const rows = db.prepare(`SELECT type, value, labels FROM metrics WHERE name = ? AND ts > ? AND ts <= ?`).all(p.metric, from, to)
        .filter((r) => !p.labels || Object.entries(p.labels).every(([k, v]) => (parse(r.labels, {})[k]) === v));
      if (!rows.length) return { value: 0, n: 0 };
      const vals = rows.map((r) => r.value || 0);
      const agg = p.agg || (rows[0].type === 'counter' ? 'sum' : 'avg');
      const value = agg === 'sum' ? vals.reduce((a, b) => a + b, 0) : agg === 'max' ? Math.max(...vals) : agg === 'min' ? Math.min(...vals) : vals.reduce((a, b) => a + b, 0) / vals.length;
      return { value, n: rows.length };
    }
    default:
      return null;
  }
}

function describe(rule, value) {
  const t = RULE_TYPES[rule.type] || { label: rule.type, unit: '' };
  const v = value == null ? 'n/a' : `${Math.round(value * 100) / 100}${t.unit ? ` ${t.unit}` : ''}`;
  const scope = [rule.params.service, rule.params.route].filter(Boolean).join(' ');
  return `${t.label}${scope ? ` (${scope})` : ''} is ${v}`;
}

export function createAlerts(db, { publicUrl, log } = {}) {
  const loadRules = () => db.prepare('SELECT * FROM alert_rules WHERE enabled = 1').all().map((r) => ({ ...r, params: parse(r.params, {}), channels: parse(r.channels, []) }));

  async function deliver(rule, state, value, message, link) {
    const deliveries = [];
    for (const ch of rule.channels || []) {
      if (ch.type === 'inapp') { deliveries.push({ type: 'inapp', ok: true }); continue; }
      if (!ch.url) continue;
      const body = ch.type === 'slack'
        ? { text: `${state === 'firing' ? ':rotating_light:' : ':white_check_mark:'} *${rule.name}* — ${state.toUpperCase()}\n${message}${link ? `\n<${link}|Open in Tracebeam>` : ''}` }
        : { rule: { id: rule.id, name: rule.name, type: rule.type }, state, value, message, link, ts: Date.now() };
      try {
        const res = await fetch(ch.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
        deliveries.push({ type: ch.type, ok: res.ok, status: res.status });
      } catch (e) {
        deliveries.push({ type: ch.type, ok: false, error: e.message });
      }
    }
    return deliveries;
  }

  async function transition(rule, state, value, message) {
    const now = Date.now();
    db.prepare('UPDATE alert_rules SET state = ?, last_change = ?, last_value = ? WHERE id = ?').run(state, now, value, rule.id);
    const link = publicUrl ? `${publicUrl}/alerts?rule=${rule.id}` : null;
    const ev = db.prepare('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)').run(rule.id, now, state, value, message, '[]');
    const deliveries = await deliver(rule, state, value, message, link);
    db.prepare('UPDATE alert_events SET deliveries = ? WHERE id = ?').run(JSON.stringify(deliveries), ev.lastInsertRowid);
    if (state === 'firing' && rule.create_issue) {
      db.prepare(`INSERT INTO issues(title, status, severity, description, source_type, source_ref, service, created, updated, timeline) VALUES(?, 'open', 'high', ?, 'alert', ?, ?, ?, ?, ?)`)
        .run(`Alert: ${rule.name}`, message, String(rule.id), rule.params.service || null, now, now, JSON.stringify([{ ts: now, text: `Opened by alert "${rule.name}": ${message}` }]));
    }
    log && log(`alert ${rule.name} -> ${state}: ${message}`);
  }

  function inMute(rule) {
    const m = rule.params.mute;
    if (!m || m.from == null || m.to == null) return false;
    const d = new Date();
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    const days = m.days || [0, 1, 2, 3, 4, 5, 6];
    if (!days.includes(d.getUTCDay())) return false;
    return m.from <= m.to ? h >= m.from && h < m.to : h >= m.from || h < m.to;
  }

  async function evaluate(now = Date.now()) {
    for (const rule of loadRules()) {
      if (rule.type === 'new_error_group') continue;
      let fire = false;
      let value = null;
      try {
        const p = rule.params;
        const m = measure(db, rule.type, p, now);
        if (!m) { db.prepare('UPDATE alert_rules SET last_eval = ? WHERE id = ?').run(now, rule.id); continue; }
        value = m.value;
        const minN = Number(p.minRequests) || 0;
        if (p.mode === 'anomaly') {
          // Compare against the same metric over the preceding 12 windows.
          const windowMs = (Number(p.windowMin) || 15) * 60000;
          const hist = [];
          for (let i = 1; i <= 12; i++) { const h = measure(db, rule.type, p, now - i * windowMs); if (h && h.n >= Math.max(1, minN / 2)) hist.push(h.value); }
          const mean = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
          const sd = hist.length > 1 ? Math.sqrt(hist.reduce((a, b) => a + (b - mean) ** 2, 0) / (hist.length - 1)) : 0;
          const floor = Number(p.threshold) || 0; // minimum absolute value to care about
          fire = m.n >= minN && value > floor && value > mean + 3 * Math.max(sd, mean * 0.1, 0.5) && (rule.type !== 'error_rate' || (m.extra || 0) >= 5);
        } else {
          const thr = Number(p.threshold);
          const op = p.op || (rule.type === 'throughput' ? '<' : '>');
          if (rule.type === 'silence' || rule.type === 'job_silence') fire = value >= (Number(p.windowMin) || 15);
          else if (Number.isFinite(thr)) fire = m.n >= minN && (op === '<' ? value < thr : value > thr);
        }
        if (inMute(rule)) fire = false;
        db.prepare('UPDATE alert_rules SET last_eval = ?, last_value = ? WHERE id = ?').run(now, value, rule.id);
        if (fire && rule.state !== 'firing') await transition(rule, 'firing', value, describe(rule, value));
        else if (!fire && rule.state === 'firing') await transition(rule, 'resolved', value, `${describe(rule, value)} — back to normal`);
      } catch (e) {
        log && log(`alert evaluation failed for ${rule.name}: ${e.message}`);
      }
    }
  }

  async function onNewErrorGroup(g) {
    for (const rule of loadRules().filter((r) => r.type === 'new_error_group')) {
      if (rule.params.service && rule.params.service !== g.service) continue;
      if (inMute(rule)) continue;
      const msg = `New error group in ${g.service}: ${g.class}: ${String(g.message).slice(0, 200)}${g.operation ? ` (at ${g.operation})` : ''}${g.version ? ` — first seen in ${g.version}` : ''}`;
      const now = Date.now();
      const ev = db.prepare('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)').run(rule.id, now, 'firing', 1, msg, '[]');
      db.prepare('UPDATE alert_rules SET last_change = ?, last_eval = ? WHERE id = ?').run(now, now, rule.id);
      const deliveries = await deliver(rule, 'firing', 1, msg, publicUrl ? `${publicUrl}/errors/${g.fingerprint}` : null);
      db.prepare('UPDATE alert_events SET deliveries = ? WHERE id = ?').run(JSON.stringify(deliveries), ev.lastInsertRowid);
      if (rule.create_issue) {
        db.prepare(`INSERT INTO issues(title, status, severity, description, source_type, source_ref, service, created, updated, timeline) VALUES(?, 'open', 'high', ?, 'error', ?, ?, ?, ?, ?)`)
          .run(`${g.class}: ${String(g.message).slice(0, 120)}`, msg, g.fingerprint, g.service, now, now, JSON.stringify([{ ts: now, text: 'Opened by new-error-group alert' }]));
      }
    }
  }

  return { evaluate, onNewErrorGroup, test: (rule) => deliver({ ...rule, channels: parse(rule.channels, rule.channels) }, 'test', 0, `Test notification for "${rule.name}"`, publicUrl) };
}
