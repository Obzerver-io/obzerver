// Public status pages: components mapped to services/routes, a status computed
// from live traffic, 90-day uptime bars, and incidents (manual or automatic).
import crypto from 'node:crypto';
import type { Db, Row } from './db.js';

export type ComponentStatus = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'no_data';
export type IncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';
export type Impact = 'minor' | 'major' | 'critical';

export interface StatusComponent {
  id: string;
  name: string;
  service: string;
  /** route or job name; null = the whole service */
  operation: string | null;
  /** p95 above this marks the component degraded */
  latencyMs: number | null;
}

export interface StatusPage {
  id: number; slug: string; title: string; description: string | null; components: StatusComponent[];
  autoIncidents: boolean; published: boolean; created: number; updated: number;
}

export interface IncidentUpdate { ts: number; status: IncidentStatus; text: string }

export interface Incident {
  id: number; pageId: number; title: string; status: IncidentStatus; impact: Impact; components: string[];
  auto: boolean; created: number; updated: number; resolvedAt: number | null; updates: IncidentUpdate[];
}

export interface PageInput {
  slug?: string; title?: string; description?: string | null; autoIncidents?: boolean; published?: boolean;
  components?: Array<Partial<StatusComponent>>;
}

export const STATUS_ORDER: ComponentStatus[] = ['no_data', 'operational', 'degraded', 'partial_outage', 'major_outage'];
export const INCIDENT_STATUSES: IncidentStatus[] = ['investigating', 'identified', 'monitoring', 'resolved'];
export const IMPACTS: Impact[] = ['minor', 'major', 'critical'];
const IMPACT_STATUS: Record<Impact, ComponentStatus> = { minor: 'degraded', major: 'partial_outage', critical: 'major_outage' };
const LIVE_WINDOW = 10 * 60e3;
const DAY = 86400e3;

const parse = <T>(s: unknown, fb: T): T => { try { return typeof s === 'string' ? (JSON.parse(s) as T) : fb; } catch { return fb; } };
const worst = (list: ComponentStatus[]): ComponentStatus => list.reduce((a, b) => (STATUS_ORDER.indexOf(b) > STATUS_ORDER.indexOf(a) ? b : a), 'no_data' as ComponentStatus);

export const toPage = (r: Row): StatusPage => ({
  id: r.id, slug: r.slug, title: r.title, description: r.description, components: parse<StatusComponent[]>(r.components, []),
  autoIncidents: !!r.auto_incidents, published: !!r.published, created: r.created, updated: r.updated,
});

export const toIncident = (r: Row): Incident => ({
  id: r.id, pageId: r.page_id, title: r.title, status: r.status, impact: r.impact, components: parse<string[]>(r.components, []),
  auto: !!r.auto, created: r.created, updated: r.updated, resolvedAt: r.resolved_at, updates: parse<IncidentUpdate[]>(r.updates, []),
});

// ------------------------------------------------------------------ validation & persistence

export function slugify(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 60);
}

export function validatePage(db: Db, b: PageInput, id?: number): string | null {
  if (!b.title?.trim()) return 'title is required';
  const slug = slugify(b.slug || b.title);
  if (!slug) return 'slug is required';
  const clash = db.get<{ id: number }>('SELECT id FROM status_pages WHERE slug = ?', slug);
  if (clash && clash.id !== id) return `slug "${slug}" is already used`;
  for (const c of b.components || []) {
    if (!c.name?.trim()) return 'every component needs a name';
    if (!c.service?.trim()) return `component "${c.name}" needs an application`;
  }
  return null;
}

export function savePage(db: Db, b: PageInput, id?: number): number {
  const now = Date.now();
  const components: StatusComponent[] = (b.components || []).map((c) => ({
    id: c.id || crypto.randomBytes(4).toString('hex'),
    name: String(c.name).trim(), service: String(c.service).trim(), operation: c.operation?.trim() || null,
    latencyMs: c.latencyMs ? Number(c.latencyMs) : null,
  }));
  const vals = [slugify(b.slug || b.title!), b.title!.trim(), b.description ?? null, JSON.stringify(components), b.autoIncidents === false ? 0 : 1, b.published === false ? 0 : 1];
  if (id) { db.run('UPDATE status_pages SET slug = ?, title = ?, description = ?, components = ?, auto_incidents = ?, published = ?, updated = ? WHERE id = ?', ...vals, now, id); return id; }
  return db.run('INSERT INTO status_pages(slug, title, description, components, auto_incidents, published, created, updated) VALUES(?, ?, ?, ?, ?, ?, ?, ?)', ...vals, now, now).lastId;
}

export function deletePage(db: Db, id: number): void {
  db.run('DELETE FROM incidents WHERE page_id = ?', id);
  db.run('DELETE FROM status_pages WHERE id = ?', id);
}

export function createIncident(db: Db, pageId: number, b: { title: string; impact?: Impact; status?: IncidentStatus; components?: string[]; message?: string; auto?: boolean }): number {
  const now = Date.now();
  const status = INCIDENT_STATUSES.includes(b.status as IncidentStatus) ? b.status! : 'investigating';
  const impact = IMPACTS.includes(b.impact as Impact) ? b.impact! : 'minor';
  const updates: IncidentUpdate[] = [{ ts: now, status, text: b.message?.trim() || 'We are investigating this issue.' }];
  return db.run('INSERT INTO incidents(page_id, title, status, impact, components, auto, created, updated, resolved_at, updates) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    pageId, b.title.trim(), status, impact, JSON.stringify(b.components || []), b.auto ? 1 : 0, now, now, status === 'resolved' ? now : null, JSON.stringify(updates)).lastId;
}

export function updateIncident(db: Db, id: number, b: { status?: IncidentStatus; impact?: Impact; title?: string; components?: string[]; message?: string }): boolean {
  const r = db.get('SELECT * FROM incidents WHERE id = ?', id);
  if (!r) return false;
  const inc = toIncident(r);
  const now = Date.now();
  const status = b.status && INCIDENT_STATUSES.includes(b.status) ? b.status : inc.status;
  const impact = b.impact && IMPACTS.includes(b.impact) ? b.impact : inc.impact;
  if (b.message?.trim() || status !== inc.status) inc.updates.push({ ts: now, status, text: b.message?.trim() || `Status changed to ${status}.` });
  db.run('UPDATE incidents SET title = ?, status = ?, impact = ?, components = ?, updated = ?, resolved_at = ?, updates = ? WHERE id = ?',
    b.title?.trim() || inc.title, status, impact, JSON.stringify(b.components ?? inc.components), now,
    status === 'resolved' ? (inc.resolvedAt ?? now) : null, JSON.stringify(inc.updates), id);
  return true;
}

// ------------------------------------------------------------------ computed status

interface Health { status: ComponentStatus; requests: number; errorRate: number | null; p95: number | null }

function componentScope(c: StatusComponent): { sql: string; args: string[] } {
  return c.operation ? { sql: 'service = ? AND name = ?', args: [c.service, c.operation] } : { sql: 'service = ?', args: [c.service] };
}

/** Status from the last 10 minutes of real traffic. */
export function liveHealth(db: Db, c: StatusComponent, now = Date.now()): Health {
  const s = componentScope(c);
  const rows = db.all<{ duration: number; status: number | null; failed: number }>(`SELECT duration, status, failed FROM traces WHERE ${s.sql} AND ts > ? AND ts <= ?`, ...s.args, now - LIVE_WINDOW, now);
  if (!rows.length) return { status: 'no_data', requests: 0, errorRate: null, p95: null };
  const bad = rows.filter((r) => r.failed || (r.status ?? 0) >= 500).length;
  const rate = bad / rows.length;
  const d = rows.map((r) => r.duration).sort((a, b) => a - b);
  const p95 = d[Math.min(d.length - 1, Math.ceil(d.length * 0.95) - 1)];
  return { status: classify(rate, bad, rows.length, c.latencyMs != null && p95 > c.latencyMs), requests: rows.length, errorRate: Math.round(rate * 10000) / 100, p95: Math.round(p95 * 10) / 10 };
}

/**
 * Outage levels are judged on the lower bound of the 95% Wilson interval of the
 * failure rate, so a few failures in a small sample cannot declare an outage.
 */
export function wilsonLower(bad: number, n: number, z = 1.96): number {
  if (!n) return 0;
  const p = bad / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.max(0, (centre - margin) / denom);
}

function classify(rate: number, bad: number, n: number, slow: boolean): ComponentStatus {
  const lower = wilsonLower(bad, n);
  if (lower >= 0.25) return 'major_outage';
  if (lower >= 0.1) return 'partial_outage';
  if ((rate >= 0.02 && bad >= 1) || slow) return 'degraded';
  return 'operational';
}

export interface UptimeDay { day: number; status: ComponentStatus; requests: number; errorRate: number | null }

/** Daily availability (non-5xx share) for the last `days` days, plus incidents that touched the component. */
export function uptime(db: Db, c: StatusComponent, incidents: Incident[], days = 90, now = Date.now()): { days: UptimeDay[]; uptime: number | null } {
  const s = componentScope(c);
  const start = Math.floor(now / DAY) * DAY - (days - 1) * DAY;
  const rows = db.all<{ d: number; n: number; bad: number | null }>(
    `SELECT CAST((ts - ?) / ? AS INTEGER) d, COUNT(*) n, SUM(CASE WHEN failed = 1 OR status >= 500 THEN 1 ELSE 0 END) bad FROM traces WHERE ${s.sql} AND ts >= ? GROUP BY d`,
    start, DAY, ...s.args, start);
  const byDay = new Map(rows.map((r) => [r.d, r]));
  let total = 0;
  let bad = 0;
  const out: UptimeDay[] = [];
  for (let i = 0; i < days; i++) {
    const r = byDay.get(i);
    const dayStart = start + i * DAY;
    const dayEnd = dayStart + DAY;
    const n = r?.n ?? 0;
    const b = r?.bad ?? 0;
    total += n; bad += b;
    const rate = n ? b / n : null;
    let status: ComponentStatus = n ? classify(rate ?? 0, b, n, false) : 'no_data';
    // An incident on this component that day raises the day to at least its impact.
    for (const inc of incidents) {
      if (!inc.components.includes(c.id) || inc.created >= dayEnd || (inc.resolvedAt ?? now) < dayStart) continue;
      status = worst([status, IMPACT_STATUS[inc.impact]]);
    }
    out.push({ day: dayStart, status, requests: n, errorRate: rate == null ? null : Math.round(rate * 10000) / 100 });
  }
  return { days: out, uptime: total ? Math.round((1 - bad / total) * 100000) / 1000 : null };
}

export interface PageView {
  page: StatusPage;
  overall: ComponentStatus;
  components: Array<StatusComponent & { status: ComponentStatus; live: Health; uptime: number | null; days: UptimeDay[] }>;
  active: Incident[];
  recent: Incident[];
  generatedAt: number;
}

export function pageView(db: Db, page: StatusPage, now = Date.now()): PageView {
  const incidents = db.all('SELECT * FROM incidents WHERE page_id = ? AND (resolved_at IS NULL OR resolved_at > ?) ORDER BY created DESC', page.id, now - 90 * DAY).map(toIncident);
  const active = incidents.filter((i) => i.status !== 'resolved');
  const components = page.components.map((c) => {
    const live = liveHealth(db, c, now);
    // A declared incident wins over a calmer live reading; it never makes a component look better.
    const declared = active.filter((i) => i.components.includes(c.id)).map((i) => IMPACT_STATUS[i.impact]);
    const status = worst([live.status, ...declared]);
    const u = uptime(db, c, incidents, 90, now);
    return { ...c, status, live, uptime: u.uptime, days: u.days };
  });
  const overall = components.length ? worst(components.map((c) => c.status)) : 'no_data';
  return { page, overall, components, active, recent: incidents.filter((i) => i.status === 'resolved' && (i.resolvedAt ?? 0) > now - 14 * DAY), generatedAt: now };
}

/** Public JSON: nothing about routes or services, only names and states. */
export function publicView(v: PageView) {
  return {
    title: v.page.title,
    description: v.page.description,
    status: v.overall,
    components: v.components.map((c) => ({ id: c.id, name: c.name, status: c.status, uptime: c.uptime, days: c.days.map((d) => ({ day: d.day, status: d.status })) })),
    incidents: [...v.active, ...v.recent].map((i) => ({
      id: i.id, title: i.title, status: i.status, impact: i.impact, created: i.created, resolvedAt: i.resolvedAt,
      components: i.components.map((id) => v.page.components.find((c) => c.id === id)?.name).filter(Boolean),
      updates: [...i.updates].reverse(),
    })),
    generatedAt: v.generatedAt,
  };
}

// ------------------------------------------------------------------ automatic incidents

/**
 * Opens an incident when a component's live traffic reaches a partial or major
 * outage, and resolves it once the component is operational again.
 */
export function runAutoIncidents(db: Db, now = Date.now(), log?: (m: string) => void): void {
  for (const page of db.all('SELECT * FROM status_pages WHERE auto_incidents = 1').map(toPage)) {
    const openAll = db.all("SELECT * FROM incidents WHERE page_id = ? AND status != 'resolved'", page.id).map(toIncident);
    const open = openAll.filter((i) => i.auto);
    for (const c of page.components) {
      const h = liveHealth(db, c, now);
      const mine = open.find((i) => i.components.includes(c.id));
      // A person is already handling this component: never stack an automatic incident on theirs.
      const manual = openAll.some((i) => !i.auto && i.components.includes(c.id));
      const bad = h.status === 'partial_outage' || h.status === 'major_outage';
      if (bad && !mine && !manual) {
        const impact: Impact = h.status === 'major_outage' ? 'critical' : 'major';
        createIncident(db, page.id, {
          title: `${c.name}: ${h.status === 'major_outage' ? 'major outage' : 'elevated error rate'}`, impact, components: [c.id], auto: true,
          message: `Automatically detected: ${h.errorRate}% of requests are failing. We are investigating.`,
        });
        log?.(`status page ${page.slug}: opened incident for ${c.name}`);
      } else if (mine && h.status === 'operational') {
        updateIncident(db, mine.id, { status: 'resolved', message: 'Error rates are back to normal. This incident is resolved.' });
        log?.(`status page ${page.slug}: resolved incident for ${c.name}`);
      } else if (mine && bad && h.status === 'major_outage' && mine.impact !== 'critical') {
        updateIncident(db, mine.id, { impact: 'critical', message: `Escalated: ${h.errorRate}% of requests are failing.` });
      }
    }
  }
}

// ------------------------------------------------------------------ public HTML

const esc = (s: string): string => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

const LABEL: Record<ComponentStatus, string> = {
  operational: 'Operational', degraded: 'Degraded performance', partial_outage: 'Partial outage', major_outage: 'Major outage', no_data: 'No data',
};
const COLOR: Record<ComponentStatus, string> = {
  operational: '#0ca30c', degraded: '#e6a100', partial_outage: '#ec835a', major_outage: '#d03b3b', no_data: '#c7c7d1',
};
const HEADLINE: Record<ComponentStatus, string> = {
  operational: 'All systems operational', degraded: 'Some systems are degraded', partial_outage: 'Partial system outage', major_outage: 'Major system outage', no_data: 'Status unavailable',
};

const fmtDate = (ts: number): string => new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', hour12: false }) + ' UTC';

/** A self-contained, server-rendered page: works without JavaScript and refreshes itself. */
export function renderStatusHtml(v: ReturnType<typeof publicView>, branding = true): string {
  const comp = v.components.map((c) => `
    <div class="comp">
      <div class="row"><span class="name">${esc(c.name)}</span><span class="st" style="color:${COLOR[c.status]}">${LABEL[c.status]}</span></div>
      <div class="bars" role="img" aria-label="${esc(c.name)} daily status, last 90 days">${c.days.map((d) => `<i style="background:${COLOR[d.status]}" title="${new Date(d.day).toISOString().slice(0, 10)}: ${LABEL[d.status]}"></i>`).join('')}</div>
      <div class="row small"><span>90 days ago</span><span>${c.uptime == null ? '' : `${c.uptime}% uptime`}</span><span>Today</span></div>
    </div>`).join('');
  const incident = (i: (typeof v.incidents)[number]) => `
    <div class="inc">
      <div class="row"><b>${esc(i.title)}</b><span class="pill ${i.status === 'resolved' ? 'ok' : 'live'}">${esc(i.status)}</span></div>
      ${i.components.length ? `<div class="small">Affects: ${i.components.map((n) => esc(String(n))).join(', ')}</div>` : ''}
      ${i.updates.map((u) => `<div class="upd"><b>${esc(u.status[0].toUpperCase() + u.status.slice(1))}</b> — ${esc(u.text)}<div class="small">${fmtDate(u.ts)}</div></div>`).join('')}
    </div>`;
  const active = v.incidents.filter((i) => i.status !== 'resolved');
  const past = v.incidents.filter((i) => i.status === 'resolved');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60"><title>${esc(v.title)} status</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#f6f6f8;color:#18181b}
main{max-width:760px;margin:0 auto;padding:40px 20px 60px}h1{font-size:24px;margin:0 0 6px}p.d{color:#52525b;margin:0 0 24px}
.banner{border-radius:10px;padding:16px 18px;color:#fff;font-weight:600;font-size:16px;margin-bottom:28px}
.card{background:#fff;border:1px solid #e4e4e7;border-radius:10px;margin-bottom:24px}
.comp{padding:16px 18px;border-bottom:1px solid #f0f0f2}.comp:last-child{border-bottom:0}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}.name{font-weight:600}.st{font-size:14px;font-weight:500}
.bars{display:flex;gap:2px;height:30px;margin:10px 0 6px}.bars i{flex:1;border-radius:2px;min-width:2px}
.small{font-size:12px;color:#71717a}h2{font-size:16px;margin:30px 0 12px}
.inc{padding:16px 18px;border-bottom:1px solid #f0f0f2}.inc:last-child{border-bottom:0}.upd{margin-top:10px;font-size:14px;line-height:1.45}
.pill{font-size:12px;padding:2px 9px;border-radius:999px;font-weight:600}.pill.ok{background:#e7f6e7;color:#0a7a0a}.pill.live{background:#fdecec;color:#b42323}
footer{margin-top:36px;font-size:12px;color:#a1a1aa;text-align:center}
</style></head><body><main>
<h1>${esc(v.title)}</h1>${v.description ? `<p class="d">${esc(v.description)}</p>` : '<p class="d"></p>'}
<div class="banner" style="background:${COLOR[v.status]}">${HEADLINE[v.status]}</div>
${active.length ? `<h2>Active incidents</h2><div class="card">${active.map(incident).join('')}</div>` : ''}
<div class="card">${comp || '<div class="comp small">No components yet.</div>'}</div>
<h2>Past incidents</h2>${past.length ? `<div class="card">${past.map(incident).join('')}</div>` : '<p class="small">No incidents in the last 14 days.</p>'}
<footer>Updated ${fmtDate(v.generatedAt)}${branding ? ' · Powered by Obzerver' : ''}</footer>
</main></body></html>`;
}
