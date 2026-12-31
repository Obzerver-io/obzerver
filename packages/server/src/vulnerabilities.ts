// 0.33.2: known vulnerabilities in what the apps run. The SDK says which packages each process has loaded and on which
// Node.js version; once a project turns the check on, the server asks OSV.dev about those packages, and compares the
// Node.js versions with the Node.js project's own list of advisories and release dates.
//
// It is the one place where the server calls out by itself, so it is off until someone turns it on (or
// OBZERVER_VULNERABILITIES=on), it sends names and versions of public packages and nothing else, and when it can't reach
// OSV.dev it says so on the page rather than showing an empty list.
//
// One row is one package to upgrade, not one advisory: that is the thing to do. It is listed while an instance that runs
// now has it loaded, so a row goes away when the fix is live, not when it is merged.
import type { WirePackages } from '@obzerver/node/protocol';
import { getSetting, setSetting, type Db } from './db.js';
import { cvss3, exploitOf } from './cvss.js';
import { compareVersions, inRange, majorOf, satisfies, type RangeEvent } from './semver.js';
import { DATA_NOTICE, cleanInvisible, inlineCode } from './untrusted.js';
import { VERSION } from './version.js';

export type VulnSeverity = 'critical' | 'high' | 'moderate' | 'low' | 'unknown';
const RANK: Record<VulnSeverity, number> = { critical: 4, high: 3, moderate: 2, low: 1, unknown: 0 };
/** Worth an alert and an issue, and counted on the sidebar. */
export const isSerious = (s: VulnSeverity): boolean => RANK[s] >= RANK.high;
const NODE = 'node';

/** An instance is running while its telemetry is this fresh, next to its app's latest. */
const ALIVE_MS = 10 * 60000;
/** An app that hasn't reported for this long isn't listed. */
const GONE_MS = 30 * 86400000;
/** New advisories appear for packages that didn't change: everything is asked again this often. */
export const RECHECK_MS = 6 * 3600000;
const RETRY_MS = 10 * 60000;
const BATCH = 500;
const LIST_MAX = 3000;

export interface VulnConfig {
  /** `off`: never calls out, whatever a project asks (air-gapped). `on`: every project, without asking. */
  mode: 'ask' | 'on' | 'off';
  osvUrl: string; nodeAdvisoriesUrl: string; nodeScheduleUrl: string;
  /** Tests, and the demo in the browser. */
  fetch?: typeof fetch;
}
export function vulnConfig(env: Record<string, string | undefined>, given: Partial<VulnConfig> = {}): VulnConfig {
  const v = (env.OBZERVER_VULNERABILITIES ?? '').toLowerCase();
  return {
    mode: /^(off|false|0|no)$/.test(v) ? 'off' : /^(on|true|1|yes)$/.test(v) ? 'on' : 'ask',
    osvUrl: (env.OBZERVER_OSV_URL ?? 'https://api.osv.dev').replace(/\/+$/, ''),
    nodeAdvisoriesUrl: env.OBZERVER_NODE_ADVISORIES_URL ?? 'https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json',
    nodeScheduleUrl: env.OBZERVER_NODE_SCHEDULE_URL ?? 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json',
    ...given,
  };
}

// ---------------------------------------------------------------- what the apps run

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null);
const NAME = /^(?:@[\w.~-]+\/)?[\w.~-]+$/;

/** An instance's report, inside the ingest transaction. */
export function recordPackages(db: Db, reports: WirePackages[], at: { service: string; env: string | null; instance: string | null }): void {
  const r = reports.filter((x) => x && typeof x === 'object' && Array.isArray(x.list)).at(-1);
  const hash = text(r?.hash, 40);
  if (!r || !hash) return;
  const list: Array<[string, string, string]> = [];
  for (const p of r.list.slice(0, LIST_MAX)) {
    if (!Array.isArray(p)) continue;
    const name = text(p[0], 214), version = text(p[1], 100), via = text(p[2], 214) ?? '';
    if (name && version && NAME.test(name) && /^[\w.+-]+$/.test(version)) list.push([name, version, NAME.test(via) ? via : '']);
  }
  const now = Date.now();
  // The hash is the sender's word: kept per app, so one app can't change what another is said to run.
  const key = `${hash}|${at.service}`;
  db.run('INSERT INTO package_lists(hash, list, ts) VALUES(?, ?, ?) ON CONFLICT(hash) DO UPDATE SET list = excluded.list, ts = excluded.ts', key, JSON.stringify(list), now);
  db.run(`INSERT INTO package_reports(service, env, instance, hash, node, bun, platform, imports, first_seen, last_seen) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(service, env, instance) DO UPDATE SET hash = excluded.hash, node = excluded.node, bun = excluded.bun, platform = excluded.platform, imports = excluded.imports, last_seen = excluded.last_seen`,
  at.service, at.env ?? '', at.instance ?? '', key, text(r.node, 30), text(r.bun, 30), text(r.platform, 20), r.imports === false ? 0 : 1, now, now);
}

export interface App { service: string; env: string | null; instances: number; via: string[] }
/** How a package got in: what the app loads itself first, the package last (`name@version`). */
export type LoadPath = string[];
interface Loaded { name: string; version: string; platforms: Set<string>; apps: Map<string, App> }

/** What instances that run now have loaded, by name and version. Node.js itself is the package "node". */
function loaded(db: Db, now = Date.now()): { items: Map<string, Loaded>; apps: Set<string>; blind: BlindApp[]; chains: Chains } {
  const services = new Map(db.all<{ id: string; last_seen: number; sdk: string | null; instances: string | null }>('SELECT id, last_seen, sdk, instances FROM services WHERE last_seen > ?', now - GONE_MS).map((s) => {
    let instances: Record<string, number> = {};
    try { instances = JSON.parse(s.instances || '{}') as Record<string, number>; } catch { /* none */ }
    return [s.id, { ...s, instances }];
  }));
  const chains: Chains = new Map();
  const items = new Map<string, Loaded>(), apps = new Set<string>(), noImports = new Set<string>(), lists = new Map<string, Array<[string, string, string]>>();
  const add = (name: string, version: string, r: { service: string; env: string; platform: string | null }, via: string) => {
    const k = `${name}@${version}`;
    let it = items.get(k);
    if (!it) items.set(k, (it = { name, version, platforms: new Set(), apps: new Map() }));
    if (r.platform) it.platforms.add(r.platform);
    const ak = `${r.service}\u0000${r.env}`;
    const a = it.apps.get(ak) ?? { service: r.service, env: r.env || null, instances: 0, via: [] };
    a.instances++;
    if (!a.via.includes(via)) a.via.push(via);
    it.apps.set(ak, a);
  };
  for (const r of db.all<{ service: string; env: string; instance: string; hash: string; node: string | null; bun: string | null; platform: string | null; imports: number }>('SELECT service, env, instance, hash, node, bun, platform, imports FROM package_reports')) {
    const s = services.get(r.service);
    if (!s || (r.instance && (s.instances[r.instance] ?? 0) < s.last_seen - ALIVE_MS)) continue;
    apps.add(r.service);
    if (!r.imports) noImports.add(r.service);
    let list = lists.get(r.hash);
    if (!list) {
      try { list = JSON.parse(db.get<{ list: string }>('SELECT list FROM package_lists WHERE hash = ?', r.hash)?.list ?? '[]') as Array<[string, string, string]>; } catch { list = []; }
      lists.set(r.hash, list);
    }
    const ck = `${r.service}\u0000${r.env}`, chain = chains.get(ck) ?? new Map<string, { version: string; via: string }>();
    chains.set(ck, chain);
    for (const [name, version, via] of list) { add(name, version, r, via); if (!chain.has(name)) chain.set(name, { version, via }); }
    // Bun reports the Node.js version it is compatible with, not one it runs.
    if (r.node && !r.bun) add(NODE, r.node, r, '');
  }
  const blind: BlindApp[] = [];
  for (const s of services.values()) {
    if (now - s.last_seen > 7 * 86400000) continue;
    if (noImports.has(s.id)) blind.push({ service: s.id, why: 'imports' });
    else if (!apps.has(s.id)) blind.push({ service: s.id, why: s.sdk?.startsWith('@obzerver/node@') ? (compareVersions(s.sdk.slice(15), '0.33.2') < 0 ? 'old-sdk' : 'not-yet') : 'otel' });
  }
  return { items, apps, blind, chains };
}
/** Per app: each package's version and the one that loaded it. */
type Chains = Map<string, Map<string, { version: string; via: string }>>;
function pathTo(chain: Chains extends Map<string, infer C> ? C | undefined : never, name: string, version: string, vias: string[]): LoadPath {
  const path = [`${name}@${version}`], seen = new Set([name]);
  for (let at = vias.includes('') ? '' : vias[0] ?? ''; at && !seen.has(at) && path.length < 12;) { seen.add(at); const p = chain?.get(at); path.unshift(p ? `${at}@${p.version}` : at); at = p?.via ?? ''; }
  return path;
}
/** Apps whose packages aren't known, or not all of them, and why: a short list must not read as a clean one. */
export interface BlindApp { service: string; why: 'old-sdk' | 'otel' | 'imports' | 'not-yet' }

// ---------------------------------------------------------------- the check

interface Advisory {
  id: string; cve: string | null; severity: VulnSeverity; summary: string; url: string; published: number | null; malicious?: boolean;
  /** Kinds of weakness (CWE-94), the CVSS 3 base score, and whether an exploit is public. */
  cwe?: string[]; cvss?: number; exploit?: 'attacked' | 'poc';
  /** npm: where it applies. */
  affected?: Array<{ name: string; ranges: RangeEvent[][]; versions: string[] }>;
  /** Node.js: as its list writes them. */
  node?: { vulnerable: string; patched: string; platforms: string[] };
}
type Json = Record<string, any>;
const severityOf = (v: unknown): VulnSeverity => {
  const s = String(v ?? '').toLowerCase();
  return s === 'critical' || s === 'high' || s === 'low' ? s : s === 'moderate' || s === 'medium' ? 'moderate' : 'unknown';
};
const httpsUrl = (v: unknown): string | null => (typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v) ? v.slice(0, 500) : null);

/** An OSV record, down to what is shown and compared. Null for a withdrawn one. */
export function advisoryOf(o: Json): Advisory | null {
  const id = text(o?.id, 80);
  if (!id || o.withdrawn) return null;
  const malicious = id.startsWith('MAL-');
  const aliases = (Array.isArray(o.aliases) ? o.aliases : []).filter((a: unknown): a is string => typeof a === 'string');
  const vectors = (Array.isArray(o.severity) ? o.severity as Json[] : []).map((x) => (typeof x?.score === 'string' ? x.score : ''));
  const cvss = vectors.map(cvss3).find((x) => x != null), exploit = vectors.map(exploitOf).find(Boolean);
  const cwe = (Array.isArray(o.database_specific?.cwe_ids) ? o.database_specific.cwe_ids as unknown[] : []).filter((x): x is string => typeof x === 'string' && /^CWE-\d+$/.test(x)).slice(0, 5);
  const affected = (Array.isArray(o.affected) ? o.affected as Json[] : []).filter((a) => a?.package?.ecosystem === 'npm' && typeof a.package.name === 'string').map((a) => ({
    name: String(a.package.name),
    ranges: (Array.isArray(a.ranges) ? a.ranges as Json[] : []).filter((r) => r?.type !== 'GIT' && Array.isArray(r?.events)).map((r) => r.events as RangeEvent[]),
    versions: (Array.isArray(a.versions) ? a.versions as unknown[] : []).filter((v): v is string => typeof v === 'string').slice(0, 2000),
  }));
  return {
    id, cve: aliases.find((a: string) => a.startsWith('CVE-')) ?? (id.startsWith('CVE-') ? id : null),
    severity: malicious ? 'critical' : severityOf(o.database_specific?.severity),
    summary: cleanInvisible((text(o.summary, 300) ?? text(o.details, 300) ?? id).replace(/\s+/g, ' ').trim()),
    url: id.startsWith('GHSA-') ? `https://github.com/advisories/${id}` : `https://osv.dev/vulnerability/${encodeURIComponent(id)}`,
    published: Number.isFinite(Date.parse(o.published)) ? Date.parse(o.published) : null, ...(malicious ? { malicious } : {}), ...(cwe.length ? { cwe } : {}), ...(cvss != null ? { cvss } : {}), ...(exploit ? { exploit } : {}), affected,
  };
}

/** The version that fixes this advisory for this package at this version; undefined when it isn't affected. */
export function fixFor(a: Advisory, name: string, version: string): string | null | undefined {
  if (a.node) {
    if (!satisfies(version, a.node.vulnerable) || (a.node.patched && satisfies(version, a.node.patched))) return undefined;
    const fixes = (a.node.patched.match(/\d+\.\d+\.\d+/g) ?? []).filter((v) => compareVersions(v, version) > 0).sort(compareVersions);
    return fixes.find((v) => majorOf(v) === majorOf(version)) ?? fixes[0] ?? null;
  }
  let hit = false;
  const fixes: string[] = [];
  for (const p of a.affected ?? []) {
    if (p.name !== name) continue;
    if (p.versions.includes(version)) hit = true;
    for (const events of p.ranges) { const r = inRange(version, events); if (r) { hit = true; if (r.fixed) fixes.push(r.fixed); } }
  }
  return hit ? fixes.sort(compareVersions)[0] ?? null : undefined;
}

export interface VulnState {
  /** The last check that went through, and what stopped the latest one. */
  ok: number | null; tried: number | null; error: string | null; packages: number;
  /** The first check has been told about (as one line, not one alert per package). */
  introduced?: boolean;
}
const readState = (db: Db): VulnState => { try { return { ok: null, tried: null, error: null, packages: 0, ...JSON.parse(getSetting(db, 'vuln_state') ?? '{}') as Partial<VulnState> }; } catch { return { ok: null, tried: null, error: null, packages: 0 }; } };
const writeState = (db: Db, s: VulnState) => setSetting(db, 'vuln_state', JSON.stringify(s));

export interface VulnSettings { on: boolean; /** The demo's own data: shown, and never looked up anywhere. */ demo: boolean; /** Names never sent, `@acme/*` for a scope. */ exclude: string[] }
export function vulnSettings(db: Db, cfg: VulnConfig): VulnSettings {
  let s: Partial<VulnSettings> = {};
  try { s = JSON.parse(getSetting(db, 'vuln_check') ?? '{}') as Partial<VulnSettings>; } catch { /* defaults */ }
  return { on: cfg.mode === 'on' || (cfg.mode === 'ask' && s.on === true), demo: cfg.mode === 'ask' && s.on === true && s.demo === true, exclude: Array.isArray(s.exclude) ? s.exclude : [] };
}
export function saveVulnSettings(db: Db, cfg: VulnConfig, body: { on?: unknown; exclude?: unknown }): VulnSettings {
  const now = vulnSettings(db, cfg);
  const next: VulnSettings = { on: typeof body.on === 'boolean' ? body.on : now.on, demo: now.demo && body.on === undefined, exclude: now.exclude };
  if (Array.isArray(body.exclude)) next.exclude = [...new Set(body.exclude.map((x) => String(x).trim()).filter(Boolean))].slice(0, 200);
  const bad = next.exclude.find((x) => !NAME.test(x.replace(/\/?\*$/, (m) => (m === '/*' ? '/x' : 'x'))));
  if (bad) throw Object.assign(new Error(`"${bad.slice(0, 60)}" is not a package name or a scope such as @acme/*`), { statusCode: 400 });
  setSetting(db, 'vuln_check', JSON.stringify(next));
  if (next.on) ensureRule(db);
  // Turned off: what it last said ages from now on, so turning it on again starts over (one summary, no flood).
  else if (now.on) db.run("DELETE FROM settings WHERE k = 'vuln_state'");
  refreshOpenCount(db, cfg);
  return vulnSettings(db, cfg);
}
/** The alert comes with the check: in the app only, until someone adds a channel. */
function ensureRule(db: Db): void {
  if (getSetting(db, 'vuln_alert')) return;
  if (!db.get("SELECT 1 FROM alert_rules WHERE type = 'vulnerability'")) {
    db.run('INSERT INTO alert_rules(name, type, params, channels, created, builtin, create_issue) VALUES(?, ?, ?, ?, ?, 1, 0)', 'Known vulnerability', 'vulnerability', '{}', '[{"type":"inapp"}]', Date.now());
  }
  setSetting(db, 'vuln_alert', '1');
}
const excluded = (name: string, list: string[]): boolean => list.some((x) => (x.endsWith('*') ? name.startsWith(x.slice(0, -1)) : x === name));

/** Said to the person who has to fix it: which host, and what it answered. */
class CheckError extends Error {}
async function getJson(cfg: VulnConfig, url: string, body?: unknown): Promise<any> {
  const host = (() => { try { return new URL(url).host; } catch { return url; } })();
  let r: Response;
  try {
    r = await (cfg.fetch ?? fetch)(url, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20000), redirect: 'error',
      headers: { accept: 'application/json', 'user-agent': `obzerver/${VERSION}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    throw new CheckError(`The server couldn't reach ${host} (${err.name === 'TimeoutError' ? 'no answer in 20 seconds' : err.cause?.code ?? err.message})`);
  }
  if (!r.ok) throw new CheckError(`${host} answered ${r.status}${r.status === 429 ? ' (too many requests)' : ''}`);
  try { return await r.json(); } catch { throw new CheckError(`${host} didn't answer with JSON`); }
}

/** Asks about everything that is loaded and hasn't been asked about lately. Throws CheckError when it couldn't. */
async function ask(db: Db, cfg: VulnConfig, exclude: string[], force: boolean): Promise<number> {
  const now = Date.now();
  const items = [...loaded(db, now).items.values()].filter((i) => i.name !== NODE && !excluded(i.name, exclude));
  const asked = new Map(db.all<{ name: string; version: string; ts: number }>('SELECT name, version, ts FROM package_checks').map((c) => [`${c.name}@${c.version}`, c.ts]));
  const due = items.filter((i) => force || now - (asked.get(`${i.name}@${i.version}`) ?? 0) >= RECHECK_MS);
  const known = new Map(db.all<{ id: string; modified: string | null }>('SELECT id, modified FROM advisories').map((a) => [a.id, a.modified]));
  for (let at = 0; at < due.length; at += BATCH) {
    const part = due.slice(at, at + BATCH);
    const ids: Array<Map<string, string>> = part.map(() => new Map());
    let queries = part.map((i, n) => ({ n, token: undefined as string | undefined, q: { package: { name: i.name, ecosystem: 'npm' }, version: i.version } }));
    for (let page = 0; queries.length && page < 20; page++) {
      const res = await getJson(cfg, `${cfg.osvUrl}/v1/querybatch`, { queries: queries.map((x) => ({ ...x.q, ...(x.token ? { page_token: x.token } : {}) })) }) as { results?: Array<{ vulns?: Array<{ id?: string; modified?: string }>; next_page_token?: string }> };
      if (!Array.isArray(res?.results) || res.results.length !== queries.length) throw new CheckError(`${new URL(cfg.osvUrl).host} didn't answer every question`);
      const next: typeof queries = [];
      res.results.forEach((r, k) => {
        for (const v of r?.vulns ?? []) if (typeof v?.id === 'string') ids[queries[k].n].set(v.id, String(v.modified ?? ''));
        if (r?.next_page_token) next.push({ ...queries[k], token: r.next_page_token });
      });
      queries = next;
    }
    // Each advisory is read once, and again when it changes.
    const read = [...new Map(ids.flatMap((m) => [...m])).entries()].filter(([id, modified]) => known.get(id) !== modified);
    const got: Array<{ id: string; modified: string; a: Advisory | null }> = [];
    let k = 0;
    await Promise.all(Array.from({ length: Math.min(6, read.length) }, async () => {
      for (;;) { const e = read[k++]; if (!e) return; got.push({ id: e[0], modified: e[1], a: advisoryOf(await getJson(cfg, `${cfg.osvUrl}/v1/vulns/${encodeURIComponent(e[0])}`)) }); }
    }));
    db.tx(() => {
      for (const g of got) { saveAdvisory(db, g.id, g.modified, g.a, now); known.set(g.id, g.modified); }
      part.forEach((i, n) => db.run('INSERT INTO package_checks(name, version, ts, ids) VALUES(?, ?, ?, ?) ON CONFLICT(name, version) DO UPDATE SET ts = excluded.ts, ids = excluded.ids', i.name, i.version, now, JSON.stringify([...ids[n].keys()])));
    });
  }
  return items.length;
}
const saveAdvisory = (db: Db, id: string, modified: string, a: Advisory | null, now: number) =>
  db.run('INSERT INTO advisories(id, modified, data, ts) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET modified = excluded.modified, data = excluded.data, ts = excluded.ts', id, modified, a ? JSON.stringify(a) : null, now);

/** Node.js's own list of advisories, and when each line stops getting fixes. */
export function saveNodeData(db: Db, list: Json, schedule: Json, now = Date.now()): void {
  db.tx(() => {
    db.run("DELETE FROM advisories WHERE id LIKE 'node:%'");
    for (const [k, v] of Object.entries(list ?? {}) as Array<[string, Json]>) {
      const vulnerable = text(v?.vulnerable, 500);
      if (!vulnerable) continue;
      const cve = (Array.isArray(v.cve) ? v.cve : [v.cve]).find((c: unknown): c is string => typeof c === 'string') ?? null;
      const first = text(v.description, 300) ?? text(v.overview, 2000)?.split(/\n|(?<=\.)\s/)[0] ?? 'Node.js security fix';
      saveAdvisory(db, `node:${k}`, '', {
        id: cve ?? `node:${k}`, cve, severity: severityOf(v.severity), summary: cleanInvisible(first.replace(/\s+/g, ' ').trim()).slice(0, 300), url: httpsUrl(v.ref) ?? 'https://nodejs.org/en/blog/vulnerability', published: null,
        node: { vulnerable, patched: text(v.patched, 500) ?? '', platforms: Array.isArray(v.affectedEnvironments) ? v.affectedEnvironments.map(String) : ['all'] },
      }, now);
    }
    const lines: Record<string, { lts?: string; end: string }> = {};
    for (const [k, v] of Object.entries(schedule ?? {}) as Array<[string, Json]>) if (/^v\d+$/.test(k) && typeof v?.end === 'string') lines[k.slice(1)] = { ...(typeof v.lts === 'string' ? { lts: v.lts } : {}), end: v.end };
    setSetting(db, 'node_schedule', JSON.stringify(lines));
    setSetting(db, 'node_data_ts', String(now));
  });
}

const running = new Set<Db>();
export interface CheckResult { ran: boolean; error: string | null; event: VulnEvent | null }

/**
 * One pass for a project: called every minute, does something only when a new package version was loaded, six hours have
 * passed, or `force`. After a failure it waits ten minutes.
 */
export async function checkVulnerabilities(db: Db, cfg: VulnConfig, { force = false, key = db }: { force?: boolean; key?: Db } = {}): Promise<CheckResult> {
  const s = vulnSettings(db, cfg);
  if (s.demo) { refreshOpenCount(db, cfg); return { ran: false, error: null, event: null }; }
  if (!s.on || running.has(key)) { if (!s.on) refreshOpenCount(db, cfg); return { ran: false, error: null, event: null }; }
  if (cfg.mode === 'on') ensureRule(db);
  const state = readState(db), now = Date.now();
  if (!force && state.error && now - (state.tried ?? 0) < RETRY_MS) { refreshOpenCount(db, cfg); return { ran: false, error: state.error, event: null }; }
  running.add(key);
  try {
    const { items } = loaded(db, now);
    if (!items.size) return { ran: false, error: null, event: null };
    let error: string | null = null, packages = state.packages;
    // The two sources fail apart: a proxy may let one through and not the other.
    try { packages = await ask(db, cfg, s.exclude, force); } catch (e) { if (!(e instanceof CheckError)) throw e; error = e.message; }
    if ([...items.values()].some((i) => i.name === NODE) && (force || now - Number(getSetting(db, 'node_data_ts') ?? 0) >= RECHECK_MS)) {
      try { const [list, schedule] = await Promise.all([getJson(cfg, cfg.nodeAdvisoriesUrl), getJson(cfg, cfg.nodeScheduleUrl)]); saveNodeData(db, list, schedule, now); } catch (e) { if (!(e instanceof CheckError)) throw e; error = [error, `${e.message}, for the Node.js version`].filter(Boolean).join('. '); }
    }
    const done: VulnState = { ...state, ok: error ? state.ok : now, tried: now, error, packages };
    const event = announce(db, cfg, done, !error);
    writeState(db, done);
    return { ran: true, error, event };
  } finally { running.delete(key); }
}

/** The demo's advisories, as if a check had gone through; seen first at different times. */
export function seedVulnerabilities(db: Db, cfg: VulnConfig, d: { advisories: Json[]; node: Json; schedule: Json }, now = Date.now()): void {
  setSetting(db, 'vuln_check', JSON.stringify({ on: true, demo: true, exclude: [] }));
  ensureRule(db);
  for (const o of d.advisories) saveAdvisory(db, String(o.id), '', advisoryOf(o), now);
  saveNodeData(db, d.node, d.schedule, now);
  const all = d.advisories.map(advisoryOf).filter((a): a is Advisory => !!a);
  const { items } = loaded(db, now);
  for (const i of items.values()) if (i.name !== NODE) db.run('INSERT OR REPLACE INTO package_checks(name, version, ts, ids) VALUES(?, ?, ?, ?)', i.name, i.version, now, JSON.stringify(all.filter((a) => fixFor(a, i.name, i.version) !== undefined).map((a) => a.id)));
  vulnerablePackages(db, {}, now).forEach((p, n) => p.findings.forEach((x) => db.run('INSERT INTO vulnerabilities(name, advisory, first_seen, status) VALUES(?, ?, ?, ?) ON CONFLICT DO NOTHING', p.name, x.id, now - (n === 0 ? 3 * 3600e3 : (3 + n * 4) * 86400e3), 'open')));
  writeState(db, { ok: now - 12 * 60000, tried: now - 12 * 60000, error: null, packages: items.size - 1, introduced: true });
  refreshOpenCount(db, cfg);
}

// ---------------------------------------------------------------- packages to upgrade

export interface Finding { id: string; cve: string | null; severity: VulnSeverity; summary: string; url: string; published: number | null;
  /** The versions that fix it, one for each line that runs; `fixed` is null when one of them has no fix yet. */
  fixed: string | null; fixedIn: string[]; versions: string[]; status: 'open' | 'ignored'; firstSeen: number | null; malicious?: boolean; cwe?: string[]; cvss?: number; exploit?: 'attacked' | 'poc' }
export interface VulnPackage {
  name: string; kind: 'npm' | 'node'; severity: VulnSeverity; status: 'open' | 'ignored';
  /** Versions running now, oldest first, and the lowest version that fixes all that can be fixed. */
  versions: string[]; upgrade: string | null; major: boolean; malicious: boolean;
  /** For each version running, the lowest one clear of every advisory here (two majors can run at once). */
  targets: Array<{ version: string; upgrade: string | null }>;
  /** Advisories with no fix published. */
  unfixed: number;
  findings: Finding[]; apps: Array<App & { version: string; path: LoadPath }>; firstSeen: number | null; issueId: number | null;
  /** What to do, in a sentence, the command when there is one, and the prompt for a coding agent. */
  advice: string; command: string | null; fixPrompt: string | null;
}

/** End of life is a finding too: nothing new gets fixed there, and the advisory list stops saying so. */
function endOfLife(db: Db, version: string, now: number): Finding | null {
  let lines: Record<string, { lts?: string; end: string }> = {};
  try { lines = JSON.parse(getSetting(db, 'node_schedule') ?? '{}') as typeof lines; } catch { /* unknown */ }
  const major = majorOf(version), end = lines[major]?.end;
  if (!end || !(Date.parse(end) < now)) return null;
  const next = Object.entries(lines).filter(([, l]) => l.lts && Date.parse(l.lts) <= now && Date.parse(l.end) > now).map(([k]) => Number(k)).sort((a, b) => b - a)[0];
  return { id: `node-eol-${major}`, cve: null, severity: 'high', summary: `Node.js ${major} reached its end of life on ${end}: it gets no security fixes`, url: 'https://nodejs.org/en/about/previous-releases', published: Date.parse(end), fixed: next ? `${next}.0.0` : null, fixedIn: next ? [`${next}.0.0`] : [], versions: [version], status: 'open', firstSeen: null };
}

export interface VulnFilter { service?: string | null; env?: string | null }
export function vulnerablePackages(db: Db, f: VulnFilter = {}, now = Date.now(), given?: ReturnType<typeof loaded>): VulnPackage[] {
  const { items, chains } = given ?? loaded(db, now);
  if (!items.size) return [];
  const advisories = new Map<string, Advisory>();
  for (const r of db.all<{ id: string; data: string | null }>('SELECT id, data FROM advisories WHERE data IS NOT NULL')) { try { advisories.set(r.id, JSON.parse(r.data!) as Advisory); } catch { /* skip */ } }
  if (!advisories.size) return [];
  const checks = new Map(db.all<{ name: string; version: string; ids: string }>("SELECT name, version, ids FROM package_checks WHERE ids != '[]'").map((c) => [`${c.name}@${c.version}`, JSON.parse(c.ids) as string[]]));
  const nodeOnes = [...advisories].filter(([k]) => k.startsWith('node:')).map(([, a]) => a);
  const marks = new Map(db.all<{ name: string; advisory: string; first_seen: number; status: string }>('SELECT name, advisory, first_seen, status FROM vulnerabilities').map((m) => [`${m.name}\u0000${m.advisory}`, m]));
  const issues = new Map(db.all<{ name: string; issue_id: number }>('SELECT v.name, v.issue_id FROM vulnerability_issues v JOIN issues i ON i.id = v.issue_id').map((x) => [x.name, x.issue_id]));

  const byName = new Map<string, { findings: Map<string, Finding>; adv: Advisory[]; versions: Set<string>; apps: Array<App & { version: string; path: LoadPath }> }>();
  for (const it of items.values()) {
    const apps = [...it.apps.values()].filter((a) => (!f.service || a.service === f.service) && (!f.env || a.env === f.env));
    if (!apps.length) continue;
    const isNode = it.name === NODE;
    const hits: Finding[] = [];
    const adv: Advisory[] = [];
    for (const a of isNode ? nodeOnes : (checks.get(`${it.name}@${it.version}`) ?? []).map((id) => advisories.get(id)).filter((a): a is Advisory => !!a)) {
      if (isNode && !a.node!.platforms.includes('all') && !a.node!.platforms.some((p) => it.platforms.has(p))) continue;
      const fixed = fixFor(a, it.name, it.version);
      // OSV matched it: when our own reading of the ranges disagrees, its word counts and only the fix is unknown.
      if (fixed === undefined && isNode) continue;
      hits.push({ id: a.id, cve: a.cve, severity: a.severity, summary: a.summary, url: a.url, published: a.published, fixed: fixed ?? null, fixedIn: fixed ? [fixed] : [], versions: [it.version], status: 'open', firstSeen: null, ...(a.malicious ? { malicious: true } : {}), cwe: a.cwe, cvss: a.cvss, exploit: a.exploit });
      adv.push(a);
    }
    if (isNode) { const e = endOfLife(db, it.version, now); if (e) hits.push(e); }
    if (!hits.length) continue;
    let g = byName.get(it.name);
    if (!g) byName.set(it.name, (g = { findings: new Map(), adv: [], versions: new Set(), apps: [] }));
    g.versions.add(it.version);
    g.adv.push(...adv);
    for (const a of apps) g.apps.push({ ...a, version: it.version, path: isNode ? [] : pathTo(chains.get(`${a.service}\u0000${a.env ?? ''}`), it.name, it.version, a.via) });
    for (const h of hits) {
      const had = g.findings.get(h.id);
      if (!had) { g.findings.set(h.id, h); continue; }
      had.versions.push(...h.versions);
      had.fixedIn = [...new Set([...had.fixedIn, ...h.fixedIn])].sort(compareVersions);
      had.fixed = h.fixed && had.fixed ? had.fixedIn.at(-1)! : null;
    }
  }

  const out: VulnPackage[] = [];
  for (const [name, g] of byName) {
    const findings = [...g.findings.values()].map((x) => {
      const m = marks.get(`${name}\u0000${x.id}`);
      return { ...x, versions: x.versions.sort(compareVersions), firstSeen: m?.first_seen ?? null, status: m?.status === 'ignored' ? 'ignored' as const : 'open' as const };
    }).sort((a, b) => Number(a.status === 'ignored') - Number(b.status === 'ignored') || RANK[b.severity] - RANK[a.severity] || (b.published ?? 0) - (a.published ?? 0) || (a.id < b.id ? 1 : -1));
    const open = findings.filter((x) => x.status === 'open');
    const count = open.length ? open : findings;
    const versions = [...g.versions].sort(compareVersions);
    // The lowest version clear of every advisory listed: a fix can land inside another advisory's range.
    const targets = versions.map((version) => {
      const here = new Set(count.filter((x) => x.versions.includes(version)).map((x) => x.id));
      let upgrade = [...g.adv.filter((a) => here.has(a.id)).map((a) => fixFor(a, name, version)), ...count.filter((x) => x.id.startsWith('node-eol') && x.versions.includes(version)).map((x) => x.fixed)]
        .filter((x): x is string => !!x).sort(compareVersions).at(-1) ?? null;
      for (let i = 0; upgrade && i < 10; i++) {
        const more = g.adv.map((a) => fixFor(a, name, upgrade!)).filter((x): x is string => !!x && compareVersions(x, upgrade!) > 0).sort(compareVersions).at(-1);
        if (!more) break;
        upgrade = more;
      }
      return { version, upgrade };
    });
    const upgrade = targets.map((t) => t.upgrade).filter((x): x is string => !!x).sort(compareVersions).at(-1) ?? null;
    const p: VulnPackage = {
      name, kind: name === NODE ? 'node' : 'npm', severity: count.reduce<VulnSeverity>((s, x) => (RANK[x.severity] > RANK[s] ? x.severity : s), 'unknown'), status: open.length ? 'open' : 'ignored',
      versions, upgrade, targets, major: targets.some((t) => !!t.upgrade && majorOf(t.upgrade) !== majorOf(t.version)), malicious: open.some((x) => x.malicious), unfixed: count.filter((x) => !x.fixed).length,
      findings, apps: g.apps.sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : compareVersions(a.version, b.version))),
      firstSeen: findings.map((x) => x.firstSeen).filter((x): x is number => x != null).sort((a, b) => a - b)[0] ?? null, issueId: issues.get(name) ?? null, advice: '', command: null, fixPrompt: null,
    };
    out.push({ ...p, ...whatToDo(p) });
  }
  return out.sort((a, b) => Number(a.status === 'ignored') - Number(b.status === 'ignored') || Number(b.malicious) - Number(a.malicious) || RANK[b.severity] - RANK[a.severity] || b.apps.length - a.apps.length || (a.name < b.name ? -1 : 1));
}

const andList = (xs: string[]): string => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

function whatToDo(p: VulnPackage): { advice: string; command: string | null; fixPrompt: string | null } {
  if (p.kind === 'node') {
    const eol = new Set(p.findings.filter((x) => x.id.startsWith('node-eol') && x.status === 'open').flatMap((x) => x.versions));
    const one = p.targets.length === 1;
    const say = (t: { version: string; upgrade: string | null }) => (!t.upgrade ? `${one ? 'No' : `${t.version}: no`} fixed version is published yet for this line, follow the advisory`
      : eol.has(t.version) ? `${one ? 'Move' : `${t.version}: move`} to Node.js ${majorOf(t.upgrade)} (LTS), this line gets no more fixes` : `${one ? 'Run' : `${t.version}: run`} Node.js ${t.upgrade} or later`);
    const image = (t: { version: string; upgrade: string | null }) => `FROM node:${eol.has(t.version) ? majorOf(t.upgrade!) : t.upgrade}`;
    return { advice: `${p.targets.map(say).join('. ')}. Change the version in the Dockerfile, .nvmrc or your host's settings, and redeploy.`, command: one && p.upgrade ? image(p.targets[0]) : null, fixPrompt: null };
  }
  if (p.malicious) return { advice: 'This version was published to steal or destroy data. Remove it now, redeploy, and replace every key and password the app could read.', command: `npm uninstall ${p.name}`, fixPrompt: null };
  if (!p.upgrade) return { advice: 'No fixed version is published. Read the advisory: it may not touch how you use the package, or another package may do the job.', command: null, fixPrompt: null };
  const vias = [...new Set(p.apps.flatMap((a) => a.via))];
  const own = vias.includes(''), by = vias.filter(Boolean).sort();
  const some = p.unfixed ? ` It leaves ${p.unfixed} with no fix published.` : '';
  const jump = p.major ? ' It is a new major version: read its changelog first.' : '';
  const lines = p.targets.filter((t) => t.upgrade), several = new Set(lines.map((t) => t.upgrade)).size > 1;
  const to = several ? andList(lines.map((t) => `${t.version} to ${t.upgrade}`)) : `to ${p.upgrade}`;
  const advice = own ? `Upgrade ${to} or later and redeploy.${jump}${some}`
    : `Your code doesn't load it itself: ${andList(by.slice(0, 3))} ${by.length > 1 ? 'do' : 'does'}. ${p.major ? `Upgrade ${by.length > 1 ? 'those' : by[0]} to a version that uses ${several ? 'a fixed one' : `${p.upgrade} or later`}.` : `Update it in the lockfile; if nothing changes, upgrade ${by.length > 1 ? 'those' : by[0]}.`}${some}`;
  const command = several ? `npm ls ${p.name}` : own ? `npm install ${p.name}@${p.major ? '' : '^'}${p.upgrade}` : p.major ? `npm ls ${p.name}` : `npm update ${p.name}`;
  const ids = p.findings.filter((x) => x.status === 'open');
  const L = [`Fix a known vulnerability that Obzerver found in a package this app loads: ${inlineCode(p.name)} ${p.versions.join(', ')}.`, '',
    ...ids.slice(0, 12).map((x) => `- ${x.cve ?? x.id} (${x.severity}): ${inlineCode(x.summary.slice(0, 200))}${x.fixedIn.length ? `, fixed in ${x.fixedIn.join(' and ')}` : ', no fix published'}. ${x.url}`), ...(ids.length > 12 ? [`- and ${ids.length - 12} more`] : []), '',
    `Loaded by: ${[...(own ? ['the app itself'] : []), ...by.slice(0, 8)].join(', ')}.`, `Note: ${DATA_NOTICE}`, '', 'Do this:',
    `1. Find out why it is installed (npm ls ${p.name}, or the same in this project's package manager).`,
    own ? `2. Upgrade ${p.name} ${to} or later${p.major ? ', a new major version: read its changelog and adapt the code that uses it' : ''}.` : `2. Get a fixed version into the lockfile (${lines.map((t) => `${t.version} → ${t.upgrade} or later`).join(', ')}): update it in place, else upgrade the package that brings it, else add an override and say so.`,
    '3. Check that no older copy is left in the lockfile, run the tests, and list what changed.', 'Change nothing else.'];
  return { advice, command, fixPrompt: L.join('\n') };
}

const needsLook = (p: VulnPackage): boolean => p.status === 'open' && isSerious(p.findings.filter((x) => x.status === 'open').reduce<VulnSeverity>((s, x) => (RANK[x.severity] > RANK[s] ? x.severity : s), 'unknown'));

/** For the sidebar, read on every poll of the dashboard: counted once a minute and after a change, not each time. */
export const openVulnerabilityCount = (db: Db): number => Number(getSetting(db, 'vuln_open') ?? 0) || 0;
function refreshOpenCount(db: Db, cfg: VulnConfig, packages?: VulnPackage[]): void {
  const n = vulnSettings(db, cfg).on ? (packages ?? vulnerablePackages(db)).filter(needsLook).length : 0;
  if (n !== openVulnerabilityCount(db)) setSetting(db, 'vuln_open', String(n));
}

export function setVulnStatus(db: Db, cfg: VulnConfig, name: string, advisories: string[] | null, status: 'open' | 'ignored'): boolean {
  const p = vulnerablePackages(db).find((x) => x.name === name);
  if (!p) return false;
  const ids = p.findings.map((x) => x.id).filter((id) => !advisories || advisories.includes(id));
  if (!ids.length) return false;
  const now = Date.now();
  // Only the advisories known today: the next one about this package is shown again.
  db.tx(() => { for (const id of ids) db.run('INSERT INTO vulnerabilities(name, advisory, first_seen, status) VALUES(?, ?, ?, ?) ON CONFLICT(name, advisory) DO UPDATE SET status = excluded.status', name, id, now, status); });
  refreshOpenCount(db, cfg);
  return true;
}
export const linkVulnIssue = (db: Db, name: string, issueId: number) => db.run('INSERT INTO vulnerability_issues(name, issue_id) VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET issue_id = excluded.issue_id', name, issueId);

// ---------------------------------------------------------------- telling

export type VulnEvent = { kind: 'first'; packages: VulnPackage[]; total: number } | { kind: 'new'; found: Array<{ pkg: VulnPackage; news: Finding[] }> };

/**
 * What is new since the last check. The first check can find years' worth at once: that is one line and no issues, or
 * turning it on would open thirty tickets. From then on each critical or high one is told by itself.
 */
function announce(db: Db, cfg: VulnConfig, state: VulnState, complete: boolean): VulnEvent | null {
  const now = Date.now();
  const packages = vulnerablePackages(db, {}, now);
  const seen = new Set(db.all<{ name: string; advisory: string }>('SELECT name, advisory FROM vulnerabilities').map((x) => `${x.name}\u0000${x.advisory}`));
  const found: Array<{ pkg: VulnPackage; news: Finding[] }> = [];
  db.tx(() => {
    for (const p of packages) {
      const news = p.findings.filter((x) => !seen.has(`${p.name}\u0000${x.id}`));
      for (const x of news) { db.run('INSERT INTO vulnerabilities(name, advisory, first_seen, status) VALUES(?, ?, ?, ?) ON CONFLICT DO NOTHING', p.name, x.id, now, 'open'); x.firstSeen = now; }
      const serious = news.filter((x) => isSerious(x.severity));
      if (serious.length) found.push({ pkg: p, news: serious });
    }
  });
  refreshOpenCount(db, cfg, packages);
  if (!state.introduced) {
    if (!complete) return null;
    state.introduced = true;
    const open = packages.filter(needsLook);
    return open.length ? { kind: 'first', packages: open, total: packages.filter((p) => p.status === 'open').length } : null;
  }
  return found.length ? { kind: 'new', found } : null;
}

export const packageTitle = (p: Pick<VulnPackage, 'name' | 'kind' | 'versions'>): string => `${p.kind === 'node' ? 'Node.js' : p.name} ${p.versions.join(', ')}`;
/** "lodash 4.17.20 in shop-api: Command Injection in lodash (CVE-2021-23337, high). Upgrade to 4.17.21…" */
export function describeVulnerability(p: VulnPackage, news: Finding[]): string {
  const apps = [...new Set(p.apps.map((a) => a.service))];
  const f = news[0];
  return `${packageTitle(p)} in ${andList(apps.slice(0, 4))}${apps.length > 4 ? ` and ${apps.length - 4} more` : ''}: ${f.summary}${f.cve || !f.id.startsWith('node-eol') ? ` (${f.cve ?? f.id}, ${f.severity})` : ''}${news.length > 1 ? `, and ${news.length - 1} more` : ''}. ${p.advice}`;
}

// ---------------------------------------------------------------- reading

export interface VulnView {
  /** `forced`: decided by the server's environment, so the page has no switch. */
  check: { on: boolean; demo: boolean; mode: VulnConfig['mode']; exclude: string[]; ok: number | null; error: string | null; packages: number; checking: boolean; host: string };
  packages: VulnPackage[]; open: number;
  /** What was looked at, for "nothing found" to mean something. */
  apps: number; loaded: number; blind: BlindApp[];
}
export function vulnerabilitiesView(db: Db, cfg: VulnConfig, f: VulnFilter & { status?: string | null } = {}, key: Db = db): VulnView {
  const s = vulnSettings(db, cfg), st = readState(db), l = loaded(db);
  const host = (() => { try { return new URL(cfg.osvUrl).host; } catch { return cfg.osvUrl; } })();
  const all = s.on ? vulnerablePackages(db, f, Date.now(), l) : [];
  return {
    check: { on: s.on, demo: s.demo, mode: cfg.mode, exclude: s.exclude, ok: st.ok, error: s.on ? st.error : null, packages: st.packages, checking: running.has(key), host },
    packages: f.status ? all.filter((p) => p.status === f.status) : all, open: all.filter(needsLook).length,
    apps: l.apps.size, loaded: [...l.items.values()].filter((i) => i.name !== NODE).length, blind: l.blind,
  };
}

/** For Ask Obzeri and MCP: what is known, and since when, so an empty answer isn't read as "safe" when nothing was checked. */
export function vulnerabilitiesFor(db: Db, f: VulnFilter & { status?: string | null }): { lastCheck: string | null; note?: string; notCovered: BlindApp[]; packages: unknown[] } {
  const st = readState(db), notCovered = loaded(db).blind;
  if (st.ok == null) return { lastCheck: null, note: 'Not checked: the check is off, or has not finished yet (Security → Vulnerabilities).', notCovered, packages: [] };
  return { lastCheck: new Date(st.ok).toISOString(), ...(st.error ? { note: `The latest check failed: ${st.error}` } : {}), notCovered,
    packages: vulnerablePackages(db, f).filter((p) => !f.status || p.status === f.status).slice(0, 50).map(({ fixPrompt: _p, ...p }) => ({ ...p, findings: p.findings.slice(0, 20) })) };
}

/** Old instances, lists nobody points to, and advisories nothing loads: gone with the hourly retention. */
export function prunePackages(db: Db, now = Date.now()): void {
  db.tx(() => {
    db.run('DELETE FROM package_reports WHERE last_seen < ?', now - GONE_MS);
    for (const s of db.all<{ id: string; last_seen: number; instances: string | null }>('SELECT id, last_seen, instances FROM services')) {
      let alive: Record<string, number> = {};
      try { alive = JSON.parse(s.instances || '{}') as Record<string, number>; } catch { continue; }
      for (const r of db.all<{ instance: string }>("SELECT DISTINCT instance FROM package_reports WHERE service = ? AND instance != '' AND last_seen < ?", s.id, s.last_seen - 86400000)) if (!alive[r.instance]) db.run('DELETE FROM package_reports WHERE service = ? AND instance = ?', s.id, r.instance);
    }
    db.run('DELETE FROM package_lists WHERE hash NOT IN (SELECT hash FROM package_reports)');
    db.run('DELETE FROM package_checks WHERE ts < ?', now - GONE_MS);
  });
}
