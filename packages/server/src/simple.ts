// Simple mode: the dashboard in plain language. Five questions — is my app healthy, what broke, what changed,
// what should I do, and Ask Obzeri — answered from the same data the Advanced views use.
import type { Db, Row } from './db.js';
import { openChannels, sealChannels } from './vault.js';
import * as Q from './queries.js';
import { anomalyGroups } from './correlate.js';
import { forecasts as formingForecasts, llmBudgetSetting } from './forecasts.js';
import * as LLM from './llm.js';
import type { AnomalyRow } from './anomalies.js';
import { anomalyStandsOut, errorStandsOut, latestFix } from './investigate.js';
import { secretGroups } from './secrets.js';
import { openVulnerabilityCount } from './vulnerabilities.js';
import { RULE_TYPES, toRule, type Channel, type RuleParams, type RuleType } from './alerts.js';

export type Tone = 'good' | 'warn' | 'bad' | 'neutral';
export type Health = 'healthy' | 'attention' | 'broken' | 'idle' | 'no_data';

export interface Vital { id: 'working' | 'speed' | 'traffic' | 'server'; label: string; value: string; note: string; tone: Tone; usual?: string | null }
export interface Finding {
  id: string; kind: 'secret' | 'alert' | 'silent' | 'endpoint' | 'error' | 'jobs' | 'release' | 'new_errors' | 'traffic' | 'speed' | 'failures' | 'anomaly' | 'forecast';
  /** A short state next to the title: "Fixed in 1.5.1", "Still happening in 1.5.1". */
  badge?: { text: string; tone: 'good' | 'bad' | 'neutral' };
  tone: Tone; title: string; detail: string; ts?: number | null; link?: string; ask?: string;
  count?: number; users?: number; isNew?: boolean; executionId?: number | null;
}
export interface Todo {
  id: string; urgency: 'now' | 'soon' | 'later'; title: string; why: string; steps: string[];
  link?: string; linkLabel?: string; ask?: string; executionId?: number | null;
}
export interface SimpleHome {
  health: Health; headline: string; summary: string;
  vitals: Vital[];
  timeline: Array<{ t: number; count: number; failed: number }>;
  bucketMs: number;
  broke: Finding[];
  changed: Finding[];
  /** What "usual" means here, when there is enough history to say. */
  usualBasis: string | null;
  todo: Todo[];
  /** 0.30.0: heads up: what will run out if nothing changes (forecasts), soonest first. */
  ahead: Finding[];
  /** 0.30.5: the AI calls, once the project makes them. */
  ai?: { calls: number; failed: number; cost: number | null; tone: Tone; note: string } | null;
  suggestions: string[];
  apps: Array<{ id: string; lastSeen: number; reporting: boolean }>;
}

// ---------------------------------------------------------------- formatting (plain, no units jargon)

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');
const fmtMs = (v: number | null | undefined) => (v == null ? '—' : v >= 10000 ? `${(v / 1000).toFixed(0)} s` : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const fmtPct = (v: number) => (v >= 99.95 && v < 100 ? '99.9%' : v === 100 || v === 0 ? `${v}%` : v >= 10 ? `${v.toFixed(1)}%` : `${v.toFixed(v < 1 ? 2 : 1)}%`);
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n0(n)} times`);
const plural = (n: number, one: string, many = `${one}s`) => `${n0(n)} ${n === 1 ? one : many}`;
const clip = (s: string | null | undefined, n = 140) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const enc = encodeURIComponent;
const opLink = (kind: string, service: string, name: string) => `/operations/${kind}/${enc(service)}/${enc(name)}`;
const TONE_RANK: Record<Tone, number> = { bad: 0, warn: 1, neutral: 2, good: 3 };
const KIND_RANK: Partial<Record<Finding['kind'], number>> = { secret: 0, silent: 1, error: 2, endpoint: 3, jobs: 4, alert: 5 };
const byTone = (a: Finding, b: Finding) => TONE_RANK[a.tone] - TONE_RANK[b.tone] || (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) || (b.count ?? 0) - (a.count ?? 0);

/** "a password", "an AWS access key": secret labels read naturally inside a sentence (brand names keep their capitals). */
function article(label: string): string {
  const common = /^(Password|Private|Bearer|Secret|Card)\b/.test(label);
  const l = common ? label.charAt(0).toLowerCase() + label.slice(1) : label;
  return `${/^[aeiou]/i.test(l) ? 'an' : 'a'} ${l}`;
}

// ---------------------------------------------------------------- the home page

export function simpleHome(db: Db, w: Q.Window, now = Date.now()): SimpleHome {
  const meta = Q.meta(db);
  const inEnv = w.env ? new Set(meta.environments.find((e) => e.id === w.env)?.services ?? []) : null;
  const envSeen = new Map((w.env ? db.all<{ service: string; last_seen: number }>('SELECT service, last_seen FROM service_envs WHERE env = ?', w.env) : []).map((r) => [r.service, r.last_seen]));
  const services = meta.services.filter((s) => (!w.service || s.id === w.service) && (!inEnv || inEnv.has(s.id)))
    .map((s) => (w.env ? { ...s, lastSeen: envSeen.get(s.id) ?? s.lastSeen } : s));
  const apps = services.map((s) => ({ id: s.id, lastSeen: s.lastSeen, reporting: now - s.lastSeen < 15 * 60000 }));
  if (!meta.counts.traces) {
    return {
      health: 'no_data', headline: 'Waiting for your app', summary: 'Connect your app and send it a few requests. Health shows up here within seconds.',
      vitals: [], timeline: [], bucketMs: 0, broke: [], changed: [], usualBasis: null, todo: [], ahead: [], suggestions: [], apps,
    };
  }
  const ov = Q.overview(db, w);
  const k = ov.kpis;
  const usual = k.usual && k.usual.requests >= 50 ? k.usual : null;
  const live = now - w.to < 5 * 60000;

  // ---- vitals
  const vitals: Vital[] = [];
  const req = k.requests || 0;
  const ok = req ? 100 - k.failureRate : 100;
  vitals.push({
    id: 'working', label: 'Requests working', value: req ? fmtPct(ok) : '—',
    note: !req ? 'No requests in this period' : k.failed ? `${n0(k.failed)} of ${n0(req)} failed with a server error` : `All ${n0(req)} requests worked`,
    tone: !req ? 'neutral' : req >= 20 && k.failureRate >= 5 ? 'bad' : k.failureRate >= 1 && k.failed >= 3 ? 'warn' : 'good',
    usual: usual ? `usually ${fmtPct(100 - usual.failureRate)}` : null,
  });
  const slowX = usual?.p95 && k.p95 ? k.p95 / usual.p95 : null;
  vitals.push({
    id: 'speed', label: 'Speed', value: fmtMs(k.p95),
    note: k.p95 == null ? 'No requests to time' : `95% of requests finish within ${fmtMs(k.p95)}`,
    tone: k.p95 == null ? 'neutral'
      : (slowX != null && slowX >= 2 && k.p95 - usual!.p95! > 200) || k.p95 >= 5000 ? 'bad'
        : (slowX != null && slowX >= 1.4 && k.p95 - usual!.p95! > 80) || k.p95 >= 1500 ? 'warn' : 'good',
    usual: usual?.p95 ? `usually ${fmtMs(usual.p95)}` : null,
  });
  const trafficX = usual && usual.requests ? req / usual.requests : null;
  vitals.push({
    id: 'traffic', label: 'Traffic', value: n0(req),
    note: k.rpm ? `about ${n0(k.rpm)} requests a minute` : req ? `${plural(req, 'request')}` : 'Nobody called your app',
    tone: trafficX != null && trafficX <= 0.3 && live ? 'warn' : 'neutral',
    usual: trafficX == null ? null : trafficX >= 1.5 ? `${trafficX.toFixed(1)}× more than usual` : trafficX <= 0.67 ? `${Math.round((1 - trafficX) * 100)}% less than usual` : 'about usual',
  });
  const server = serverLoad(db, w, services.map((s) => s.id));
  vitals.push({
    id: 'server', label: 'Server', value: server ? (server.worst >= 90 ? 'Overloaded' : server.worst >= 75 ? 'Busy' : 'OK') : '—',
    note: server ? [server.cpu != null ? `CPU ${Math.round(server.cpu)}%` : null, server.mem != null ? `memory ${Math.round(server.mem)}%` : null, plural(server.instances, 'instance')].filter(Boolean).join(' · ') : 'No server stats yet',
    tone: !server ? 'neutral' : server.worst >= 90 ? 'bad' : server.worst >= 75 ? 'warn' : 'good',
  });

  // ---- what broke
  const broke: Finding[] = [];
  const todo: Todo[] = [];
  const suggestions: string[] = [];

  const leaks = secretGroups(db, { from: 0, to: now, service: w.service, status: 'open' });
  for (const g of leaks.slice(0, 3)) {
    const where = g.operation ? ` in ${g.operation}` : g.logger ? ` (logger ${g.logger})` : '';
    broke.push({
      id: `secret:${g.fingerprint}`, kind: 'secret', tone: 'bad', ts: g.lastSeen, count: g.count,
      title: `${cap(article(g.label))} is being written to your ${g.source === 'error' ? 'error messages' : 'logs'}`,
      detail: `${g.service}${where} · ${times(g.count)} so far. Obzerver hid it before saving, but your code still prints it.`,
      link: `/security?tab=secrets&fp=${g.fingerprint}`, ask: `Where is ${article(g.label)} leaking into the logs of ${g.service}, and how do I stop it?`,
    });
  }
  if (leaks.length > 3) broke.push({ id: 'secret:more', kind: 'secret', tone: 'bad', title: `${leaks.length - 3} more places leak secrets`, detail: 'Each one needs the same fix.', link: '/security?tab=secrets' });

  for (const s of services) {
    if (now - s.lastSeen >= 15 * 60000 && now - s.lastSeen < 2 * 86400e3) {
      broke.push({
        id: `silent:${s.id}`, kind: 'silent', tone: 'bad', ts: s.lastSeen, title: `${s.id} stopped reporting`,
        detail: 'We have not heard from it for a while. It may have crashed, been stopped, or lost its connection to Obzerver.',
        link: `/logs?service=${enc(s.id)}`, ask: `Why did ${s.id} stop reporting? What happened right before?`,
      });
    }
  }

  const alertsFiring = db.all<Row>("SELECT id, name, type, params, last_change FROM alert_rules WHERE state = 'firing' AND enabled = 1 AND type NOT IN ('secret_leak', 'attack', 'vulnerability', 'new_error_group', 'silence', 'forecast')");
  const slosSeen = new Set<number>();
  for (const a of alertsFiring) {
    if (a.type === 'slo_burn') {
      // One line per SLO, whichever burn speeds fire.
      const p = toRule(a).params;
      const slo = p.sloId ? db.get<{ id: number; name: string; target: number }>('SELECT id, name, target FROM slos WHERE id = ?', p.sloId) : null;
      if (!slo || slosSeen.has(slo.id)) continue;
      slosSeen.add(slo.id);
      const fast = alertsFiring.some((x) => x.type === 'slo_burn' && toRule(x).params.sloId === slo.id && toRule(x).params.speed === 'fast');
      broke.push({ id: `slo:${slo.id}`, kind: 'alert', tone: 'bad', ts: a.last_change, title: `${slo.name} is below its ${slo.target}% goal`, detail: `Too many requests are failing: at this pace the room for errors you allowed runs out ${fast ? 'within hours' : 'within days'}.`, link: '/slos', ask: `Why is ${slo.name} below its goal?` });
      continue;
    }
    const msg = db.get<{ message: string }>("SELECT message FROM alert_events WHERE rule_id = ? AND state = 'firing' ORDER BY ts DESC LIMIT 1", a.id)?.message;
    broke.push({ id: `alert:${a.id}`, kind: 'alert', tone: a.type === 'error_rate' ? 'bad' : 'warn', ts: a.last_change, title: `Alert: ${a.name}`, detail: clip(msg || 'Firing now', 160), link: `/alerts?rule=${a.id}` });
  }

  const errs = ov.errorGroups.slice(0, 4);
  for (const g of errs) {
    const ex = db.get<{ id: number }>('SELECT id FROM traces WHERE fingerprint = ? AND ts >= ? ORDER BY ts DESC LIMIT 1', g.fingerprint, w.from - 86400e3)?.id ?? null;
    // What it is tied to (a release, a server, a customer), over the last day, and whether a later release fixed it.
    const fix = latestFix(db, g.fingerprint);
    let tied = errorStandsOut(db, { from: w.to - 86400e3, to: w.to }, g.fingerprint)?.plain ?? null;
    // Once a later release fixed it, "roll back or fix that release" is no longer the advice.
    if (tied && fix?.verdict === 'fixed') tied = tied.replace(/^It only happens on version (\S+): roll back or fix that release\.$/, 'It only happened on version $1.');
    const badge: Finding['badge'] = fix?.verdict === 'fixed' ? { text: `Fixed in ${fix.version}`, tone: 'good' }
      : fix?.verdict === 'better' ? { text: `Rarer in ${fix.version}`, tone: 'neutral' }
        : fix?.verdict === 'not_fixed' ? { text: `Still happening in ${fix.version}`, tone: 'bad' } : undefined;
    broke.push({
      id: `error:${g.fingerprint}`, kind: 'error', tone: g.count >= 10 || g.isNew ? 'bad' : 'warn', ts: g.lastSeen, count: g.count, users: g.users, isNew: g.isNew, executionId: ex,
      title: `${g.class}${g.operation ? ` in ${g.operation}` : ''}`,
      detail: `${clip(g.message, 120)} · ${times(g.count)}${g.users ? `, ${plural(g.users, 'user')} affected` : ''}.${tied ? ` ${tied}` : ''}${fix?.verdict === 'fixed' ? ` ${fix.reason}` : ''}`, badge,
      link: `/errors/${g.fingerprint}`, ask: `Why does "${clip(g.class + ': ' + g.message, 90)}" happen${g.operation ? ` in ${g.operation}` : ''}, and how do I fix it?`,
    });
  }
  const errorOps = new Set(errs.map((g) => g.operation).filter(Boolean));
  const failing = ov.mostFailing.filter((o) => o.failed >= 3 && o.failureRate >= 5 && !errorOps.has(o.name)).slice(0, 3);
  for (const o of failing) {
    broke.push({
      id: `endpoint:${o.service}:${o.name}`, kind: 'endpoint', tone: o.failureRate >= 20 ? 'bad' : 'warn', ts: o.lastSeen, count: o.failed,
      title: `${o.name} is failing`, detail: `${fmtPct(o.failureRate)} of its requests fail (${n0(o.failed)} of ${n0(o.calls)}) · ${o.service}`,
      link: opLink('http', o.service, o.name), ask: `Why is ${o.name} failing?`,
    });
  }
  if (k.jobs >= 5 && k.jobsFailed >= 3 && k.jobsFailed / k.jobs >= 0.1) {
    const top = Q.operations(db, w, 'job').filter((j) => j.failed > 0).sort((a, b) => b.failed - a.failed)[0];
    broke.push({
      id: 'jobs', kind: 'jobs', tone: k.jobsFailed / k.jobs >= 0.25 ? 'bad' : 'warn', count: k.jobsFailed,
      title: 'Background jobs are failing', detail: `${n0(k.jobsFailed)} of ${n0(k.jobs)} runs failed${top ? `, mostly ${top.name}` : ''}`,
      link: top ? opLink('job', top.service, top.name) : '/jobs', ask: `Why are ${top ? top.name : 'background'} jobs failing?`,
    });
  }
  broke.sort(byTone);

  // ---- what changed
  const changed: Finding[] = [];
  const since = Math.min(w.from, now - 7 * 86400e3);
  const recent = Q.releases(db, w).filter((r) => r.first >= since)
    // "First version we have seen" is only news when it is the newest version of that app.
    .filter((r, i, all) => r.verdict !== 'baseline' || !all.slice(0, i).some((x) => x.service === r.service)).slice(0, 4);
  const latestPerService = new Set<string>();
  for (const r of recent) {
    const v = Q.releaseVerdict(db, r.service, r.version);
    if (!v) continue;
    const tone: Tone = v.verdict === 'regression' ? 'bad' : v.verdict === 'changed' ? 'warn' : v.verdict === 'clean' ? 'good' : 'neutral';
    const detail = releaseInPlainWords(v);
    changed.push({ id: `release:${r.service}:${r.version}`, kind: 'release', tone, ts: r.first, title: `${r.service} ${r.version} was deployed`, detail, link: `/releases?release=${enc(`${r.service}@${r.version}`)}`, ask: `What changed in ${r.service} ${r.version}${v.previous ? ` compared to ${v.previous}` : ''}?` });
    if (!latestPerService.has(r.service)) {
      latestPerService.add(r.service);
      if (v.verdict === 'regression' && v.previous) {
        todo.push({
          id: `rollback:${r.service}`, urgency: 'now', title: `Roll back ${r.service} to ${v.previous}`, why: detail.replace(/^Made things worse/, `${r.version} made things worse`),
          steps: [`Redeploy ${v.previous} (or revert the last change) to stop the damage`, 'Look at the new errors it brought', 'Ship a fix; Obzerver compares the next release automatically'],
          link: `/releases?release=${enc(`${r.service}@${r.version}`)}`, linkLabel: 'Compare with before', ask: `What broke in ${r.service} ${r.version} compared to ${v.previous}?`,
        });
      }
    }
  }
  // Anomalies found without rules: one item per group of things that went unusual together, in plain words
  // with what to do (the first member's: what started first).
  for (const g of anomalyGroups(db, w, { state: 'open' }).slice(0, 5)) {
    const a = g.members.find((m) => m.id === g.first)!;
    const bad = g.members.some((m) => m.signal === 'errors' || m.signal === 'pool_wait' || (m.signal === 'traffic' && m.direction === 'down'));
    const many = g.members.length > 1;
    // When the unusual calls are clearly tied to one release, server or customer, say so (and what to do).
    let tied: string | null = null;
    for (const m of g.members) {
      const row = db.get<AnomalyRow>('SELECT * FROM anomalies WHERE id = ?', m.id);
      tied = row ? anomalyStandsOut(db, row)?.plain ?? null : null;
      if (tied) break;
    }
    changed.push({ id: `anomaly:${g.id}`, kind: 'anomaly', tone: bad ? 'bad' : 'warn', ts: g.opened, title: g.title, detail: `${g.plain} ${tied ?? a.action}`,
      link: many ? `/anomalies?id=${g.first}` : a.link, count: many ? g.members.length : undefined,
      ask: many ? `${g.members.length} things became unusual together in ${g.services.join(', ')}, starting with ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}. What is going on?`
        : a.signal === 'pool_wait' ? `Why are requests in ${a.service} waiting for a free database connection?`
        : a.signal === 'query_latency' ? `Why did the query ${a.name.slice(0, 120)} get slower?`
          : `Why is ${a.name} ${a.signal === 'traffic' ? (a.direction === 'up' ? 'getting more traffic' : 'getting less traffic') : a.signal === 'errors' ? 'failing more' : a.signal === 'rate_limited' ? 'rate-limiting more callers' : 'slower'} than usual?` });
  }
  const newErrs = ov.errorGroups.filter((g) => g.isNew);
  if (newErrs.length) {
    changed.push({ id: 'new_errors', kind: 'new_errors', tone: 'warn', title: `${plural(newErrs.length, 'new kind', 'new kinds')} of error started`, detail: newErrs.slice(0, 3).map((g) => g.class + (g.operation ? ` in ${g.operation}` : '')).join(' · '), link: '/errors', count: newErrs.length });
  }
  if (usual) {
    if (k.failureRate > Math.max(1, usual.failureRate * 3) && k.failed >= 5) {
      changed.push({ id: 'failures', kind: 'failures', tone: 'bad', title: 'More requests are failing than usual', detail: `${fmtPct(k.failureRate)} fail right now; usually it's ${fmtPct(usual.failureRate)}.`, link: '/requests?sort=failureRate' });
    }
    if (slowX != null && slowX >= 1.4 && k.p95! - usual.p95! > 80) {
      changed.push({ id: 'speed', kind: 'speed', tone: 'warn', title: 'Your app is slower than usual', detail: `${fmtMs(k.p95)} for the slowest requests instead of the usual ${fmtMs(usual.p95)}.`, link: '/requests?sort=p95' });
    } else if (slowX != null && slowX <= 0.6 && usual.p95! - k.p95! > 50) {
      changed.push({ id: 'speed', kind: 'speed', tone: 'good', title: 'Faster than usual', detail: `${fmtMs(k.p95)} for the slowest requests instead of the usual ${fmtMs(usual.p95)}.` });
    }
    if (trafficX != null && (trafficX >= 1.8 || trafficX <= 0.5)) {
      changed.push({
        id: 'traffic', kind: 'traffic', tone: trafficX <= 0.3 && live ? 'warn' : 'neutral',
        title: trafficX >= 1.8 ? `${trafficX.toFixed(1)}× more traffic than usual` : `${Math.round((1 - trafficX) * 100)}% less traffic than usual`,
        detail: `${n0(req)} requests; usually about ${n0(usual.requests)} at this time.`, link: '/requests',
      });
    }
  }
  changed.sort((a, b) => (b.ts ?? now) - (a.ts ?? now));

  // ---- what to do (most urgent first, at most five)
  for (const g of leaks.slice(0, 2)) {
    const what = article(g.label);
    todo.unshift({
      id: `secret:${g.fingerprint}`, urgency: 'now', title: `Stop logging ${what}`,
      why: `It shows up in ${g.source === 'error' ? 'error messages' : 'the logs'} of ${g.service}${g.operation ? ` at ${g.operation}` : ''}. Anyone who can read logs could see it.`,
      steps: [`Find the line that logs it${g.operation ? ` (the code behind ${g.operation})` : ''}`, 'Log an id or a masked value instead of the secret', `Change (rotate) the ${g.label.toLowerCase()} — assume it was exposed`, 'Mark it fixed here; we will tell you if it comes back'],
      link: `/security?tab=secrets&fp=${g.fingerprint}`, linkLabel: 'See where', ask: `Where is ${what} leaking into the logs of ${g.service}, and how do I stop it?`,
    });
  }
  for (const f of broke.filter((b) => b.kind === 'silent')) {
    const id = f.id.slice('silent:'.length);
    todo.push({
      id: f.id, urgency: 'now', title: `Check that ${id} is running`, why: 'It stopped sending data, so either it is down or it lost its connection.',
      steps: ['Open your hosting dashboard (Render, Railway, Fly, Vercel, your server…) and check the app is up', 'Read its last logs before it went quiet', 'Restart or redeploy it'],
      link: f.link, linkLabel: 'Last logs', ask: f.ask,
    });
  }
  for (const f of broke.filter((b) => b.kind === 'error').slice(0, 2)) {
    todo.push({
      id: f.id, urgency: f.tone === 'bad' ? 'now' : 'soon', title: `Fix ${f.title}`,
      why: `${f.isNew ? 'A new error that ' : 'It '}happened ${times(f.count ?? 0)}${f.users ? ` to ${plural(f.users, 'user')}` : ''} in this period.`,
      steps: [f.executionId ? 'Copy the fix prompt below and paste it into your AI editor (Cursor, Claude Code, Copilot…)' : 'Open the error to see the exact line of code', 'Check the change and deploy it', 'Come back here: the error should stop showing up'],
      link: f.link, linkLabel: 'Open the error', ask: f.ask, executionId: f.executionId,
    });
  }
  for (const f of broke.filter((b) => b.kind === 'endpoint' || b.kind === 'jobs').slice(0, 1)) {
    todo.push({ id: f.id, urgency: 'soon', title: `Find out why ${f.kind === 'jobs' ? 'jobs fail' : f.title.replace(/ is failing$/, ' fails')}`, why: f.detail, steps: ['Open it and look at a failed request', 'Read the logs written during that request', 'Ask Obzeri if the cause is not obvious'], link: f.link, linkLabel: 'Open it', ask: f.ask });
  }
  const holes = openVulnerabilityCount(db);
  if (holes) {
    todo.push({
      id: 'vulnerabilities', urgency: 'soon', title: `Upgrade ${holes === 1 ? 'a package' : `${holes} packages`} with a known security hole`, why: 'Your app loads a version that others know how to attack. A newer version fixes it.',
      steps: ['Open the list: it says which version to move to', 'Copy the command, or hand it to your AI editor with Fix with AI', 'Run your app\'s tests and deploy; the row goes away by itself'],
      link: '/security?tab=vulnerabilities', linkLabel: 'Open the list',
    });
  }
  const speed = vitals.find((v) => v.id === 'speed')!;
  if (speed.tone !== 'good' && ov.slowest[0]) {
    const o = ov.slowest[0];
    todo.push({
      id: 'slow', urgency: speed.tone === 'bad' ? 'now' : 'soon', title: `Speed up ${o.name}`, why: `It's your slowest endpoint: the slowest requests take ${fmtMs(o.p95)}.`,
      steps: ['Open it and see where the time goes (database, outside APIs, your code)', 'Fix the biggest part first, often a slow or repeated database query', 'Deploy and compare'],
      link: opLink('http', o.service, o.name), linkLabel: 'See where time goes', ask: `Why is ${o.name} slow?`,
    });
  }
  if (server && server.worst >= 75) {
    todo.push({
      id: 'server', urgency: server.worst >= 90 ? 'now' : 'soon', title: server.mem != null && server.mem >= (server.cpu ?? 0) ? 'Your server is running low on memory' : 'Your server is running hot',
      why: `${server.cpu != null ? `CPU at ${Math.round(server.cpu)}%` : ''}${server.cpu != null && server.mem != null ? ', ' : ''}${server.mem != null ? `memory at ${Math.round(server.mem)}%` : ''}. Close to the limit, the app slows down or restarts.`,
      steps: ['Check whether it keeps climbing (a leak) or just follows traffic', 'Give the app more memory/CPU or add an instance', 'If it keeps climbing, look at the latest release'],
      link: '/profiler', linkLabel: 'Open the profiler', ask: 'Is my server running out of memory or CPU, and why?',
    });
  }
  // 0.30.0: what will run out if nothing changes. A heads-up, not a problem yet: it doesn't change the verdict, but a
  // likely one due within a day is on the to-do list.
  const ahead: Finding[] = [];
  for (const f of formingForecasts(db, { service: w.service }, now).forming) {
    ahead.push({ id: `forecast:${f.id}`, kind: 'forecast', tone: f.likely && f.inMs <= 6 * 3600e3 ? 'bad' : 'warn', ts: f.formed, title: f.title, detail: `${f.plain} ${f.likely ? 'Likely' : 'Possible'}: ${f.basis}`,
      link: `/anomalies?tab=forming&forecast=${f.id}`, ask: 'Is anything about to run out?' });
    if (f.likely && f.inMs <= 24 * 3600e3) {
      todo.push({ id: `forecast:${f.id}`, urgency: f.inMs <= 6 * 3600e3 ? 'now' : 'soon', title: f.kind === 'memory' ? `Stop ${f.service} running out of memory` : f.kind === 'pool' ? `Stop ${f.service} waiting for its database` : f.kind === 'slo' ? `Save the "${f.name}" error budget`
          : f.kind === 'backlog' ? `Catch up ${f.service}'s ${f.name} queue` : f.kind === 'threadpool' ? `Unblock ${f.service}'s threads` : f.kind === 'errors' ? `Fix "${f.name}" while it's rare` : f.kind === 'disk' ? 'Make room for Obzerver\'s data' : f.kind === 'llm_budget' ? `Keep LLM spend within ${f.name.startsWith('This month') ? 'this month\'s' : `${f.name}'s`} budget` : `Give ${f.service} room to grow`,
        why: f.plain, steps: f.action.split(/(?<=\.) /).slice(0, 3), link: `/anomalies?tab=forming&forecast=${f.id}`, linkLabel: 'See the forecast', ask: 'Is anything about to run out?' });
    }
  }
  const notified = db.all<{ channels: string }>('SELECT channels FROM alert_rules WHERE enabled = 1').some((r) => /"type":"(email|slack|webhook)"/.test(openChannels(r.channels, 'alert_rules')));
  if (!notified) {
    todo.push({ id: 'notify', urgency: 'later', title: 'Get told when something breaks', why: 'Alerts only show up in this dashboard right now. Add your email or Slack so you hear about problems first.', steps: ['Pick what you want to hear about', 'Add your email or a Slack webhook', 'Send a test'], link: '/alerts', linkLabel: 'Set up alerts' });
  }
  if (!meta.versions.length) {
    todo.push({ id: 'versions', urgency: 'later', title: 'Tag your deploys', why: 'With a version on each deploy, Obzerver tells you whether a release made things better or worse.', steps: ['Most CI and hosting providers are detected automatically', 'Otherwise set OBZERVER_VERSION (your version or git commit) when you deploy'], link: '/setup', linkLabel: 'How to connect' });
  }
  const URG = { now: 0, soon: 1, later: 2 };
  const seen = new Set<string>();
  const todos = todo.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true))).sort((a, b) => URG[a.urgency] - URG[b.urgency]).slice(0, 5);

  // ---- verdict
  const bad = broke.filter((b) => b.tone === 'bad').length + changed.filter((c) => c.tone === 'bad').length + vitals.filter((v) => v.tone === 'bad').length;
  const warn = broke.filter((b) => b.tone === 'warn').length + changed.filter((c) => c.tone === 'warn').length + vitals.filter((v) => v.tone === 'warn').length;
  const health: Health = bad ? 'broken' : warn ? 'attention' : req === 0 ? 'idle' : 'healthy';
  const top = broke[0] ?? changed.find((c) => c.tone === 'bad' || c.tone === 'warn');
  const headline = health === 'broken' ? (broke.length && broke.every((b) => b.kind === 'secret') ? 'Your app works, but it leaks secrets' : 'Something is broken')
    : health === 'attention' ? 'Mostly fine, a few things to look at'
      : health === 'idle' ? 'All quiet' : 'Your app is healthy';
  const issues = broke.filter((b) => b.tone !== 'good').length + changed.filter((c) => c.tone === 'bad' && c.kind !== 'new_errors').length + vitals.filter((v) => v.tone === 'bad' || v.tone === 'warn').length;
  const lower = (t: string) => (/^(A|An|Your|More|Background|Faster)\b/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t);
  const summary = health === 'healthy'
    ? `${n0(req)} requests, ${fmtPct(ok)} worked and most answered within ${fmtMs(k.p95)}.${usual ? ' That is normal for this time.' : ''}`
    : health === 'idle' ? 'No requests in this period, and nothing is wrong.'
      : top ? `${issues > 1 ? `${plural(issues, 'thing')} need a look. ` : ''}Most urgent: ${lower(top.title)}.` : `${plural(issues, 'thing')} to look at below.`;
  const summaryAhead = ahead.length && (health === 'healthy' || health === 'idle') ? `${summary} Heads up: ${ahead[0].title.charAt(0).toLowerCase()}${ahead[0].title.slice(1)}.` : summary;

  // ---- questions worth asking
  if (broke[0]?.ask) suggestions.push(broke[0].ask);
  if (ahead.length) suggestions.push('Is anything about to run out?');
  const rel = changed.find((c) => c.kind === 'release');
  if (rel?.ask) suggestions.push(rel.ask);
  suggestions.push('Is my app healthy right now?', 'What changed since yesterday?', 'What should I fix first?', 'Which page is the slowest for my users?');

  return {
    health, headline, summary: summaryAhead, vitals,
    timeline: ov.series.points.map((p: any) => ({ t: p.t, count: p.count, failed: p.s5xx ?? p.failed ?? 0 })), bucketMs: ov.series.bucketMs,
    broke, changed, usualBasis: usual?.description ?? null, todo: todos, ahead, ai: aiTile(db, w), suggestions: [...new Set(suggestions)].slice(0, 6), apps,
  };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function releaseInPlainWords(v: Q.ReleaseVerdict): string {
  const a = v.previousStats, b = v.stats;
  if (v.verdict === 'baseline') return 'The first version we have seen of this app. The next deploy is compared with it.';
  if (v.verdict === 'not_enough_data') return 'Too early to tell: not enough traffic on it yet.';
  if (v.verdict === 'clean') return `Looks good: errors ${a?.errorRate ?? 0}% → ${b.errorRate ?? 0}%, speed ${fmtMs(a?.p95)} → ${fmtMs(b.p95)}.`;
  const parts: string[] = [];
  if (a && (b.errorRate ?? 0) - (a.errorRate ?? 0) > 0.3) parts.push(`more requests fail (${a.errorRate}% → ${b.errorRate}%)`);
  for (const e of v.evidence) {
    if (e.type === 'memory_leak') parts.push('memory keeps growing (a memory leak)');
    else if (e.type === 'new_errors') parts.push(`${plural(v.newErrors.length, 'new kind', 'new kinds')} of error`);
    else if (e.type === 'latency' && a) parts.push(`slower (${fmtMs(a.p95)} → ${fmtMs(b.p95)})`);
    else if (e.type === 'memory') parts.push('uses more memory');
    else if (e.type === 'cpu') parts.push('uses more CPU');
    else if (e.type === 'event_loop') parts.push('the server is busier');
    else if (e.type === 'outbound') parts.push('calls new outside services');
    else if (e.type === 'quiet_routes') parts.push('some endpoints stopped getting traffic');
  }
  if (!parts.length) parts.push('the code now runs different database queries or calls');
  const s = [...new Set(parts)].join(', ');
  return v.verdict === 'regression' ? `Made things worse: ${s}.` : `Works, but behaves differently: ${s}.`;
}

/** Latest CPU and memory utilization across the apps' instances (the worst one counts). */
function serverLoad(db: Db, w: Q.Window, services: string[]): { cpu: number | null; mem: number | null; worst: number; instances: number } | null {
  if (!services.length) return null;
  const rows = db.all<Row>(`SELECT r.* FROM runtime r JOIN (SELECT service, instance, MAX(ts) mts FROM runtime WHERE ts >= ? AND ts <= ? AND service IN (${services.map(() => '?').join(',')})${w.env ? ' AND env = ?' : ''} GROUP BY service, instance) m
    ON r.service = m.service AND r.instance = m.instance AND r.ts = m.mts`, Math.max(w.from, w.to - 30 * 60000), w.to, ...services, ...(w.env ? [w.env] : []));
  if (!rows.length) return null;
  let cpu: number | null = null, mem: number | null = null;
  for (const r of rows) {
    const c = r.cpu == null ? null : r.cores ? r.cpu / Math.min(r.cores, r.cpu_limit || r.cores) : r.cpu;
    const heap = r.heap_used != null && r.heap_limit ? (r.heap_used / r.heap_limit) * 100 : null;
    const box = r.rss != null && r.mem_limit ? (r.rss / r.mem_limit) * 100 : null;
    const m = Math.max(heap ?? -1, box ?? -1);
    if (c != null) cpu = Math.max(cpu ?? 0, c);
    if (m >= 0) mem = Math.max(mem ?? 0, m);
  }
  return { cpu, mem, worst: Math.max(cpu ?? 0, mem ?? 0), instances: rows.length };
}

// ---------------------------------------------------------------- alerts, in plain words

export interface Preset { id: string; type: RuleType; label: string; description: string; params: RuleParams; /** Offered only once the project uses this (0.23.3). */ uses?: 'llm' | 'vulnerabilities' }

/** What a newcomer wants to hear about. Each maps to one alert type; Advanced mode shows the rules themselves. */
export const PRESETS: Preset[] = [
  { id: 'down', type: 'silence', label: 'My app goes down', description: 'No requests or data for 15 minutes', params: { windowMin: 15 } },
  { id: 'errors', type: 'error_rate', label: 'Errors suddenly jump', description: 'Far more failed requests than normal for this time', params: { mode: 'anomaly', windowMin: 15, minRequests: 20, threshold: 2 } },
  { id: 'slow', type: 'p95_latency', label: 'My app gets slow', description: 'The slowest requests take more than 1.5 seconds', params: { mode: 'threshold', windowMin: 10, threshold: 1500, op: '>', minRequests: 20 } },
  { id: 'new_error', type: 'new_error_group', label: 'A new kind of error shows up', description: 'The first time an error we have never seen happens', params: {} },
  { id: 'secret', type: 'secret_leak', label: 'A password or key leaks', description: 'Passwords, tokens, API keys or card numbers in a log line, or sent to an LLM', params: {} },
  { id: 'attack', type: 'attack', label: 'Someone attacks my app', description: 'Many failed sign-ins in a row, or a break-in attempt that got somewhere', params: {} },
  // 0.33.2: offered once the check is on (Security → Vulnerabilities).
  { id: 'vulnerability', type: 'vulnerability', label: 'A package I use has a known hole', description: 'A critical or high vulnerability in something your app loads', params: {}, uses: 'vulnerabilities' },
  { id: 'llm_errors', type: 'llm_error_rate', label: 'AI calls start failing', description: 'More than 5% of LLM calls fail', params: { mode: 'threshold', windowMin: 15, threshold: 5, op: '>', minRequests: 20 }, uses: 'llm' },
  { id: 'llm_cost', type: 'llm_cost', label: 'LLM costs spike', description: 'An hour of LLM calls costs far more than the hours before it', params: { mode: 'anomaly', windowMin: 60, threshold: 1 }, uses: 'llm' },
  { id: 'jobs', type: 'job_failure_rate', label: 'Background jobs start failing', description: 'More than 10% of job runs fail', params: { mode: 'threshold', windowMin: 15, threshold: 10, op: '>', minRequests: 5 } },
];

/** Rules that cover a preset: its type, for the whole app (not scoped to one route or service). */
const presetRules = (db: Db, p: Preset) => db.all<Row>('SELECT * FROM alert_rules WHERE type = ? ORDER BY builtin DESC, id', p.type)
  .map(toRule).filter((r) => !r.params.service && !r.params.route && !r.params.sloId);

export interface SimpleChannels { email: string; slack: string }

/** The presets this project is offered: the LLM one once it makes LLM calls (or has the rule already). */
const presetsFor = (db: Db) => {
  const llm = !!db.get<{ x: number }>("SELECT EXISTS(SELECT 1 FROM llm_calls) OR EXISTS(SELECT 1 FROM alert_rules WHERE type IN ('llm_cost', 'llm_error_rate')) x")!.x;
  const vulns = !!db.get("SELECT 1 FROM alert_rules WHERE type = 'vulnerability'");
  return PRESETS.filter((p) => !p.uses || (p.uses === 'llm' ? llm : vulns));
};

export function simpleAlerts(db: Db, { emailReady }: { emailReady: boolean }) {
  const presets = presetsFor(db).map((p) => {
    const rules = presetRules(db, p);
    const on = rules.filter((r) => r.enabled);
    const last = on.length ? db.get<{ ts: number }>(`SELECT MAX(ts) ts FROM alert_events WHERE state = 'firing' AND rule_id IN (${on.map(() => '?').join(',')})`, ...on.map((r) => r.id))?.ts ?? null : null;
    return { id: p.id, label: p.label, description: p.description, enabled: on.length > 0, firing: on.some((r) => r.state === 'firing'), lastFired: last };
  });
  // The channels of the enabled preset rules (they are kept in step when saved from here).
  const chans = PRESETS.flatMap((p) => presetRules(db, p).filter((r) => r.enabled)).flatMap((r) => r.channels);
  const channels: SimpleChannels = {
    email: chans.find((c) => c.type === 'email')?.to || '',
    slack: chans.find((c) => c.type === 'slack')?.url || '',
  };
  const events = db.all<Row>(`SELECT e.id, e.ts, e.state, e.message, r.name rule, r.type FROM alert_events e LEFT JOIN alert_rules r ON r.id = e.rule_id ORDER BY e.ts DESC LIMIT 30`)
    .map((e) => ({ id: e.id as number, ts: e.ts as number, state: e.state as string, rule: (e.rule as string) || 'Deleted rule', type: e.type as string, message: clip(e.message as string, 220), kindLabel: RULE_TYPES[e.type as RuleType]?.label ?? '' }));
  const sloSeen = new Set<number>();
  const firing = db.all<Row>("SELECT id, name, type, params, last_change FROM alert_rules WHERE state = 'firing' AND enabled = 1 AND type NOT IN ('secret_leak', 'attack', 'vulnerability')").flatMap((r) => {
    if (r.type !== 'slo_burn') return [{ id: r.id as number, name: r.name as string, since: r.last_change as number | null }];
    // Fast and slow burn of one SLO read as one plain line.
    const id = toRule(r).params.sloId;
    const slo = id ? db.get<{ name: string; target: number }>('SELECT name, target FROM slos WHERE id = ?', id) : null;
    if (!id || !slo || sloSeen.has(id)) return [];
    sloSeen.add(id);
    return [{ id: r.id as number, name: `${slo.name} is below its ${slo.target}% goal`, since: r.last_change as number | null }];
  });
  return { presets, channels, emailReady, firing, events };
}

export function saveSimpleAlerts(db: Db, body: { presets?: Record<string, boolean>; channels?: Partial<SimpleChannels> }): void {
  const want = body.channels;
  const channels = (existing: Channel[]): Channel[] => {
    if (!want) return existing;
    const keep = existing.filter((c) => c.type !== 'email' && c.type !== 'slack');
    if (!keep.some((c) => c.type === 'inapp')) keep.unshift({ type: 'inapp' });
    if (want.email?.trim()) keep.push({ type: 'email', to: want.email.trim() });
    if (want.slack?.trim()) keep.push({ type: 'slack', url: want.slack.trim() });
    return keep;
  };
  if (want?.slack && !/^https:\/\/\S+$/.test(want.slack.trim())) throw Object.assign(new Error('The Slack webhook should be an https:// URL'), { statusCode: 400 });
  if (want?.email && !want.email.split(',').every((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e.trim()))) throw Object.assign(new Error('That does not look like an email address'), { statusCode: 400 });
  db.tx(() => {
    for (const p of PRESETS) {
      const rules = presetRules(db, p);
      const on = body.presets?.[p.id];
      if (on === true && !rules.length) {
        const shared = want ? channels([{ type: 'inapp' }]) : currentChannels(db);
        db.run('INSERT INTO alert_rules(name, type, params, channels, enabled, created) VALUES(?, ?, ?, ?, 1, ?)', p.label, p.type, JSON.stringify({ ...p.params, preset: p.id }), sealChannels(shared, 'alert_rules', db), Date.now());
        continue;
      }
      for (const r of rules) {
        const enabled = on === undefined ? r.enabled : on ? (r === rules[0] ? true : r.enabled) : false;
        db.run('UPDATE alert_rules SET enabled = ?, channels = ? WHERE id = ?', enabled ? 1 : 0, sealChannels(channels(r.channels), 'alert_rules', db), r.id);
      }
    }
  });
}

function currentChannels(db: Db): Channel[] {
  const a = simpleAlerts(db, { emailReady: true }).channels;
  const out: Channel[] = [{ type: 'inapp' }];
  if (a.email) out.push({ type: 'email', to: a.email });
  if (a.slack) out.push({ type: 'slack', url: a.slack });
  return out;
}

/** One enabled preset rule to send a test through. */
export function simpleTestRule(db: Db) {
  for (const p of PRESETS) { const r = presetRules(db, p).find((x) => x.enabled && x.channels.some((c) => c.type !== 'inapp')); if (r) return r; }
  return null;
}

// ---------------------------------------------------------------- releases, in plain words

export interface SimpleCompare { label: string; before: string; after: string; tone: Tone; hint?: string }
export interface SimpleRelease {
  service: string; version: string; previous: string | null; first: number; last: number; requests: number; latest: boolean;
  verdict: Q.Verdict; tone: Tone; label: string; summary: string;
  compare: SimpleCompare[];
  newErrors: Array<{ fingerprint: string; class: string; message: string; count: number }>;
  codeChanges: string[];
  /** What to do about it, when there is something to do. */
  advice: string[] | null;
  ask: string;
}

const VERDICT_LABEL: Record<Q.Verdict, [string, Tone]> = {
  regression: ['Made things worse', 'bad'], changed: ['Works, but behaves differently', 'warn'], clean: ['Looks good', 'good'],
  not_enough_data: ['Too early to tell', 'neutral'], baseline: ['First version we have seen', 'neutral'],
};

/** Every deploy of every app, newest first, with a verdict and a before/after anyone can read. */
export function simpleReleases(db: Db, w: Q.Window): SimpleRelease[] {
  const seen = new Set<string>();
  return Q.releases(db, w).flatMap((r) => {
    const v = Q.releaseVerdict(db, r.service, r.version);
    if (!v) return [];
    const latest = !seen.has(r.service);
    seen.add(r.service);
    const [label, tone] = VERDICT_LABEL[v.verdict];
    const a = v.previousStats, b = v.stats;
    const compare: SimpleCompare[] = [];
    const worse = (x: number | null | undefined, y: number | null | undefined, ratio: number, abs: number): Tone =>
      x == null || y == null ? 'neutral' : y > x * ratio && y - x > abs ? 'bad' : x > y * ratio && x - y > abs ? 'good' : 'neutral';
    if (a) {
      compare.push({ label: 'Requests failing', before: `${a.errorRate ?? 0}%`, after: `${b.errorRate ?? 0}%`, tone: worse(a.errorRate, b.errorRate, 1.5, 0.3), hint: 'Share of requests that failed with a server error' });
      compare.push({ label: 'Slowest requests', before: fmtMs(a.p95), after: fmtMs(b.p95), tone: worse(a.p95, b.p95, 1.3, 20), hint: '95% of requests finish within this' });
      compare.push({ label: 'Average speed', before: fmtMs(a.avg), after: fmtMs(b.avg), tone: worse(a.avg, b.avg, 1.3, 10) });
      const ra = v.previousRuntime, rb = v.runtime;
      if (ra && rb) {
        if (ra.heapUsed != null && rb.heapUsed != null) compare.push({ label: 'Memory used', before: `${Math.round(ra.heapUsed)} MB`, after: `${Math.round(rb.heapUsed)} MB`, tone: worse(ra.heapUsed, rb.heapUsed, 1.3, 20) });
        if (rb.heapGrowth != null) {
          const leak = v.evidence.some((e) => e.type === 'memory_leak');
          compare.push({ label: 'Memory growth', before: ra.heapGrowth != null ? `${ra.heapGrowth.toFixed(1)} MB/h` : '—', after: `${rb.heapGrowth.toFixed(1)} MB/h`, tone: leak ? 'bad' : 'neutral', hint: leak ? 'Keeps climbing: a memory leak, the app will run out of memory and restart' : 'How fast memory grows per instance' });
        }
        const ca = ra.cpuUtil ?? ra.cpu, cb = rb.cpuUtil ?? rb.cpu;
        if (ca != null && cb != null) compare.push({ label: 'CPU', before: `${Math.round(ca)}%`, after: `${Math.round(cb)}%`, tone: worse(ca, cb, 1.3, 5) });
      }
    }
    const codeChanges: string[] = [];
    const count = (type: string, change: string) => v.changes.filter((c) => c.type === type && c.change === change).length;
    const say = (n: number, text: string) => { if (n) codeChanges.push(`${n} ${text}`); };
    say(count('query', 'new'), count('query', 'new') === 1 ? 'new database query' : 'new database queries');
    say(count('query', 'more_frequent'), count('query', 'more_frequent') === 1 ? 'database query now runs more often per request' : 'database queries now run more often per request');
    say(v.changes.filter((c) => c.change === 'slower').length, v.changes.filter((c) => c.change === 'slower').length === 1 ? 'call got slower' : 'calls got slower');
    say(count('outbound', 'new'), count('outbound', 'new') === 1 ? 'new outside service called' : 'new outside services called');
    say(count('query', 'gone') + count('outbound', 'gone') + count('method', 'gone'), 'calls no longer made');
    const quiet = v.evidence.find((e) => e.type === 'quiet_routes');
    if (quiet) codeChanges.push(quiet.text.replace('Routes that stopped after the boundary', 'Endpoints that stopped getting traffic'));
    const advice = v.verdict === 'regression' && v.previous ? [
      latest ? `Roll back to ${v.previous}: redeploy it or revert the last change` : `A later version replaced it; check that version fixed this`,
      v.newErrors.length ? 'Fix the new errors it brought (open them below)' : 'Compare a slow or failed request before and after',
      'Ship the fix: this page compares the next deploy automatically',
    ] : v.verdict === 'changed' && latest ? ['Nothing is failing more, but check the changes below are what you meant to ship'] : null;
    return [{
      service: r.service, version: r.version, previous: v.previous, first: r.first, last: r.last, requests: r.requests, latest,
      verdict: v.verdict, tone, label,
      summary: v.verdict === 'baseline' ? 'Every later deploy of this app is compared with it.' : releaseInPlainWords(v).replace(/^(Made things worse|Works, but behaves differently|Looks good): /, '').replace(/^./, (c) => c.toUpperCase()),
      compare, newErrors: v.verdict === 'baseline' ? [] : v.newErrors.slice(0, 5).map((e: Row) => ({ fingerprint: e.fingerprint as string, class: e.class as string, message: clip(e.message as string, 140), count: e.count as number })),
      codeChanges, advice,
      ask: v.verdict === 'regression' ? `What broke in ${r.service} ${r.version} compared to ${v.previous}, and how do I fix it?` : `What changed in ${r.service} ${r.version}${v.previous ? ` compared to ${v.previous}` : ''}?`,
    }];
  });
}

// ---------------------------------------------------------------- AI calls, in plain words (0.30.5)

export interface AiMonth { spent: number | null; budget: number | null; projected: number | null; billed: boolean; runsOut: string | null; monthName: string; perTenant?: number | null; perUser?: number | null;
  /** Over their own budget this month, most over first (when a budget per tenant / per user is set). */
  overTenants?: Array<{ key: string; cost: number }>; overUsers?: Array<{ key: string; cost: number }> }

/**
 * 0.30.5: this month's AI spend, whatever the window: spent, the budget (Obzerver Plus sets it), where the month ends at
 * the last day's pace, and each day's spend (for the chart on LLM calls → Spend and Simple mode's AI page).
 */
export function aiMonth(db: Db, w: Pick<Q.Window, 'service' | 'env' | 'tenant' | 'user'>, now = Date.now()): AiMonth & { days: Array<{ day: string; cost: number }>; daysInMonth: number } {
  const d = new Date(now);
  const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const monthName = d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const mq = ['ts > ?', 'ts <= ?'], ma: Array<string | number> = [monthStart, now];
  if (w.service) { mq.push('service = ?'); ma.push(w.service); }
  if (w.env) { mq.push('env = ?'); ma.push(w.env); }
  const where = mq.join(' AND ');
  const mc = LLM.costBy(db, where, ma, null, monthStart, now);
  const priced = !!db.get<{ x: number }>(`SELECT EXISTS(SELECT 1 FROM llm_calls WHERE ${where} AND cost IS NOT NULL) x`, ...ma)!.x;
  const spent = priced ? mc.by.get('') ?? 0 : null;
  const dayAgo = LLM.costBy(db, where, [Math.max(monthStart, now - 86400e3), ...ma.slice(1)], null, now - 86400e3, now).by.get('') ?? 0;
  const elapsed = Math.max(1, now - monthStart);
  const pace = elapsed >= 86400e3 ? dayAgo / 86400e3 : (spent ?? 0) / elapsed;
  const projected = spent == null ? null : spent + pace * (monthEnd - now);
  const set = w.service || w.tenant || w.user ? null : llmBudgetSetting(db);
  const fc = formingForecasts(db, {}, now).forming.find((f) => f.kind === 'llm_budget' && f.name.startsWith('This month'));
  const byDay = LLM.costBy(db, where, ma, "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')", monthStart, now).by;
  const days = Array.from({ length: d.getUTCDate() }, (_, i) => { const day = new Date(monthStart + i * 86400e3).toISOString().slice(0, 10); return { day, cost: byDay.get(day) ?? 0 }; });
  const overOf = (col: string, cap: number | null | undefined) => cap == null ? [] : [...LLM.costBy(db, `${where} AND ${col} IS NOT NULL`, ma, col, monthStart, now).by]
    .filter(([, c]) => c > cap).sort((x, y) => y[1] - x[1]).map(([key, cost]) => ({ key, cost }));
  const overTenants = overOf('tenant_id', set?.perTenant), overUsers = overOf('user_id', set?.perUser);
  return { overTenants, overUsers, spent, budget: set?.monthly ?? null, perTenant: set?.perTenant ?? null, perUser: set?.perUser ?? null, projected, billed: mc.billed, runsOut: fc ? fc.rangeWords : null, monthName,
    days, daysInMonth: Math.round((monthEnd - monthStart) / 86400e3) };
}

export interface AiProblem { id: string; tone: Tone; title: string; detail: string; count: number; link?: string; ask?: string }
export interface AiMoney { kind: 'model' | 'route' | 'user'; name: string; cost: number; share: number; calls: number; change: number | null }
export interface SimpleAi {
  used: boolean; health: Health; headline: string; summary: string;
  vitals: Array<{ id: 'calls' | 'working' | 'speed' | 'cost'; label: string; value: string; note: string; tone: Tone; usual?: string | null }>;
  month: AiMonth;
  timeline: Array<{ t: number; calls: number; failed: number; cost: number }>; bucketMs: number;
  money: AiMoney[]; problems: AiProblem[]; todo: Todo[];
}

/** What kind of failure an LLM error is, in plain words, and what to do about it. */
function aiFailure(error: string, status: number | null): { key: string; what: string; steps: string[] } {
  const e = error.toLowerCase();
  if (status === 429 || /rate.?limit|too many requests|quota/.test(e)) return { key: 'rate', what: "hit the provider's rate limit", steps: ['Retry with a short wait (most SDKs do this when you turn retries on).', 'Ask the provider for a higher limit, or spread calls over more keys or models.', 'Send fewer tokens per call: shorter prompts and history.'] };
  if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission|forbidden/.test(e)) return { key: 'auth', what: 'were turned away: the API key was not accepted', steps: ['Check the API key in your app\'s settings or environment.', 'Make sure the key has access to this model.'] };
  if (/timeout|timed out|etimedout|deadline/.test(e)) return { key: 'timeout', what: 'took too long and were cut off', steps: ['Raise the timeout for these calls, or stream the answer.', 'Ask for shorter answers (a lower max tokens).'] };
  if (/context|too long|maximum.*tokens|max_tokens/.test(e)) return { key: 'context', what: 'sent more text than the model can take', steps: ['Trim the conversation history you send.', 'Use a model with a larger context window for long inputs.'] };
  if ((status ?? 0) >= 500 || /overloaded|unavailable|internal/.test(e)) return { key: 'provider', what: "failed on the provider's side", steps: ['Retry with a short wait.', 'Fall back to another model when one is down.'] };
  return { key: 'other', what: 'failed', steps: ['Open a failed call to see the full error.'] };
}

export function simpleAi(db: Db, w: Q.Window, now = Date.now()): SimpleAi {
  const used = !!db.get<{ x: number }>('SELECT EXISTS(SELECT 1 FROM llm_calls) x')!.x;
  const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  const monthEnd = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1);
  const monthName = new Date(now).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const empty: SimpleAi = { used, health: used ? 'idle' : 'no_data', headline: used ? 'No AI calls in this period' : 'No AI calls yet', summary: used ? 'Your apps made no LLM calls in this time. Pick a longer time to see the last ones.' : 'Once your app calls OpenAI, Anthropic, Gemini or another LLM, what it costs and whether it works show up here.',
    vitals: [], month: { spent: null, budget: null, projected: null, billed: false, runsOut: null, monthName }, timeline: [], bucketMs: 0, money: [], problems: [], todo: [] };
  if (!used) return empty;
  const win = { from: w.from, to: w.to, service: w.service, env: w.env, tenant: w.tenant, tenantGuessed: w.tenantGuessed, user: w.user };
  const ov = LLM.overview(db, win) as { total: LLM.UsageTotal; previous: LLM.UsageTotal; billed: boolean; bucketMs: number; points: Array<Record<string, number>> };
  const cur = ov.total, prev = ov.previous;

  const { days: _days, ...mo } = aiMonth(db, w, now);
  const { spent, budget, projected } = mo;
  const fc = formingForecasts(db, {}, now).forming.find((f) => f.kind === 'llm_budget' && f.name.startsWith('This month'));
  const month = mo;

  if (!cur.calls) {
    return { ...empty, month, timeline: ov.points.map((p) => ({ t: p.t, calls: p.calls, failed: p.failed, cost: p.cost })), bucketMs: ov.bucketMs };
  }

  // How fast: the slowest 5% of calls, against the window before.
  const { where, args } = (() => { const parts = ['ts > ?', 'ts <= ?']; const a: Array<string | number> = [w.from, w.to]; if (w.service) { parts.push('service = ?'); a.push(w.service); } if (w.env) { parts.push('env = ?'); a.push(w.env); } return { where: parts.join(' AND '), args: a }; })();
  const p95 = (from: number, to: number) => { const v = db.all<{ d: number }>(`SELECT duration d FROM llm_calls WHERE ${where} AND duration IS NOT NULL AND error IS NULL ORDER BY duration`, from, to, ...args.slice(2)).map((r) => r.d); return v.length >= 10 ? v[Math.floor(v.length * 0.95)] : null; };
  const len = w.to - w.from;
  const slowNow = p95(w.from, w.to), slowBefore = p95(w.from - len, w.from);
  const slower = slowNow != null && slowBefore != null && slowNow > slowBefore * 1.5 && slowNow - slowBefore > 1000;

  // What failed, grouped by kind of failure and model.
  const fails = db.all<{ model: string | null; error: string; status: number | null; n: number; last: number }>(
    `SELECT model, error, status, COUNT(*) n, MAX(ts) last FROM llm_calls WHERE ${where} AND error IS NOT NULL GROUP BY model, error, status`, ...args);
  const groups = new Map<string, { key: string; model: string; what: string; steps: string[]; n: number; last: number; sample: string }>();
  for (const f of fails) {
    const k = aiFailure(f.error, f.status);
    const id = `${k.key}:${f.model ?? '?'}`;
    const g = groups.get(id) ?? { key: k.key, model: f.model ?? 'an unknown model', what: k.what, steps: k.steps, n: 0, last: 0, sample: f.error };
    g.n += f.n; g.last = Math.max(g.last, f.last); groups.set(id, g);
  }
  const failedPct = (cur.failed / cur.calls) * 100;
  const problems: AiProblem[] = [];
  const todo: Todo[] = [];
  for (const g of [...groups.values()].sort((a, b) => b.n - a.n).slice(0, 5)) {
    const modelCalls = db.get<{ n: number }>(`SELECT COUNT(*) n FROM llm_calls WHERE ${where} AND model = ?`, ...args, g.model)?.n ?? g.n;
    const share = (g.n / Math.max(1, modelCalls)) * 100;
    const tone: Tone = share >= 5 || g.key === 'auth' ? 'bad' : 'warn';
    problems.push({ id: `fail:${g.key}:${g.model}`, tone, count: g.n, title: `${plural(g.n, 'call')} to ${g.model} ${g.what}`,
      detail: `${fmtPct(share)} of its calls. Last ${clip(g.sample, 110)}`, link: `/llm/calls?sort=failed&model=${enc(g.model)}`, ask: `Why do my calls to ${g.model} fail?` });
    if (share >= 1 || g.key === 'auth') {
      todo.push({ id: `ai:${g.key}:${g.model}`, urgency: tone === 'bad' ? 'now' : 'soon',
        title: g.key === 'rate' ? `Stay under ${g.model}'s rate limit` : g.key === 'auth' ? `Fix the API key for ${g.model}` : g.key === 'timeout' ? `Stop ${g.model} calls timing out` : g.key === 'context' ? `Send ${g.model} less text` : g.key === 'provider' ? `Ride out ${g.model}'s outages` : `Fix the failing ${g.model} calls`,
        why: `${fmtPct(share)} of calls to ${g.model} ${g.what} (${times(g.n)}).`, steps: g.steps, link: `/llm/calls?sort=failed&model=${enc(g.model)}`, linkLabel: 'See the failed calls', ask: `Why do my calls to ${g.model} fail?` });
    }
  }
  if (slower) {
    problems.push({ id: 'slow', tone: 'warn', count: 0, title: 'AI answers got slower', detail: `The slowest calls take ${fmtMs(slowNow)}, up from ${fmtMs(slowBefore)} the period before.`, link: '/llm/calls?sort=slow', ask: 'Why did my AI calls get slower?' });
  }
  const costUp = cur.cost != null && prev.cost != null && prev.cost > 0.5 && cur.cost > prev.cost * 1.5;
  if (costUp) problems.push({ id: 'cost', tone: 'warn', count: 0, title: `AI costs ${(cur.cost! / prev.cost!).toFixed(1)}× the period before`, detail: `${usdPlain(cur.cost!)} against ${usdPlain(prev.cost!)}.`, link: '/llm', ask: 'Why are my AI costs up?' });
  if (budget && fc) {
    problems.unshift({ id: 'budget', tone: fc.likely ? 'bad' : 'warn', count: 0, title: `${monthName}'s budget (${usdPlain(budget)}) runs out ${fc.rangeWords === 'now' ? 'any minute' : `in ${fc.rangeWords}`}`, detail: fc.plain, link: `/anomalies?tab=forming&forecast=${fc.id}`, ask: 'When will my LLM budget run out?' });
    todo.unshift({ id: 'ai:budget', urgency: fc.likely && fc.inMs <= 3 * 86400e3 ? 'now' : 'soon', title: `Keep AI spend within ${monthName}'s budget`, why: fc.plain,
      steps: ['See which route or user spends the most, below.', 'Move simple requests to a cheaper model.', 'Cache answers to repeated questions, or raise the budget.'], link: '/llm/spend', linkLabel: 'See who spends', ask: 'How can I cut my LLM costs?' });
  } else if (budget && projected != null && projected > budget) {
    problems.unshift({ id: 'budget', tone: (spent ?? 0) >= budget ? 'bad' : 'warn', count: 0, title: `At this pace, ${monthName} ends over budget`, detail: `About ${usdPlain(projected)} by the end of the month, against a budget of ${usdPlain(budget)}.`, link: '/llm/spend', ask: 'How can I cut my LLM costs?' });
    todo.unshift({ id: 'ai:budget', urgency: 'soon', title: `Keep AI spend within ${monthName}'s budget`, why: `At this pace, about ${usdPlain(projected)} by the end of ${monthName}, against ${usdPlain(budget)}.`,
      steps: ['See which model, route or user spends the most, below.', 'Move simple requests to a cheaper model.', 'Cache answers to repeated questions, or raise the budget.'], link: '/llm/spend', linkLabel: 'See who spends', ask: 'How can I cut my LLM costs?' });
  }
  if (costUp && !todo.some((t) => t.id === 'ai:budget')) {
    todo.push({ id: 'ai:cost', urgency: 'later', title: 'Find out why AI costs went up', why: problems.find((p) => p.id === 'cost')!.title + '.', steps: ['See which model and route grew, below.', 'Move simple requests to a cheaper model.'], link: '/llm', linkLabel: 'Open LLM calls', ask: 'Why are my AI costs up?' });
  }

  // Where the money goes: models, then routes and users when there is more than one.
  const money: AiMoney[] = [];
  const total = cur.cost ?? 0;
  if (total > 0) {
    const before = LLM.usage(db, { ...win, from: w.from - len, to: w.from, by: 'model' }).rows;
    for (const r of LLM.usage(db, { ...win, by: 'model' }).rows.filter((r) => (r.cost ?? 0) > 0).slice(0, 4)) {
      const b = before.find((x) => x.key === r.key)?.cost ?? null;
      money.push({ kind: 'model', name: r.key, cost: r.cost!, share: r.cost! / total, calls: r.calls, change: b ? r.cost! / b - 1 : null });
    }
    for (const by of ['operation', 'user'] as const) {
      const sp = LLM.spend(db, { ...win, by, limit: 4 });
      const rows = sp.rows.filter((r) => (r.cost ?? 0) > 0 && !r.key.startsWith('('));
      if (rows.length < 2 && by === 'operation') continue;
      for (const r of rows.slice(0, 3)) money.push({ kind: by === 'operation' ? 'route' : 'user', name: r.key, cost: r.cost!, share: sp.total ? r.cost! / sp.total : 0, calls: r.calls, change: r.previous ? r.cost! / r.previous - 1 : null });
    }
  }

  const health: Health = problems.some((p) => p.tone === 'bad') || failedPct >= 5 ? 'broken' : problems.length ? 'attention' : 'healthy';
  // 0.30.5: a plain verdict on top; the specifics, and when, underneath (the numbers are in the cards).
  problems.sort((a, b) => TONE_RANK[a.tone] - TONE_RANK[b.tone]);
  const top = problems[0];
  const verdict = (p: AiProblem) => p.id === 'budget' ? 'Your AI is spending too fast'
    : p.id.startsWith('fail:rate') ? 'Some AI calls are being turned away' : p.id.startsWith('fail:auth') ? "Your AI provider doesn't accept your key"
    : p.id.startsWith('fail:timeout') ? 'Some AI calls take too long' : p.id.startsWith('fail:') ? 'Some AI calls fail'
    : p.id === 'slow' ? 'Your AI answers got slower' : p.id === 'cost' ? 'Your AI costs went up' : p.title;
  const headline = health === 'healthy' ? 'Your AI is running smoothly' : failedPct >= 5 ? 'Many AI calls fail' : verdict(top);
  const answered = !cur.failed ? 'Every call answered' : 'Nearly every call answered';
  const quick = slowBefore == null ? 'quickly' : 'as quick as usual';
  const why = !top ? (budget && projected != null ? `${answered}, ${quick}, and ${monthName} is on track to stay within its ${usdPlain(budget)} budget.` : `${answered}, ${quick}, and spending is steady.`)
    : top.id === 'budget' && budget && fc ? `${monthName}'s ${usdPlain(budget)} budget runs out ${fc.rangeWords === 'now' ? 'any minute' : `in ${fc.rangeWords}`}, before the month is over.`
    : top.id === 'budget' && budget && projected != null ? `At this pace, ${monthName} ends at about ${usdPlain(projected)}, over its ${usdPlain(budget)} budget.`
    : `${top.title}.`;
  const summary = problems.length > 1 ? `${why} ${problems.length === 2 ? 'One more thing' : `${problems.length - 1} more things`} below.` : why;
  const vitals: SimpleAi['vitals'] = [
    { id: 'calls', label: 'AI calls', value: n0(cur.calls), note: 'in this period', tone: 'neutral', usual: prev.calls ? `${cur.calls >= prev.calls ? '+' : '−'}${Math.abs(Math.round((cur.calls / prev.calls - 1) * 100))}% vs before` : null },
    { id: 'working', label: 'Working', value: fmtPct(100 - failedPct), note: cur.failed ? `${plural(cur.failed, 'call')} failed` : 'none failed', tone: failedPct >= 5 ? 'bad' : failedPct >= 1 ? 'warn' : 'good' },
    { id: 'speed', label: 'Speed', value: fmtMs(slowNow), note: 'the slowest calls take', tone: slower ? 'warn' : 'good', usual: slowBefore != null ? `was ${fmtMs(slowBefore)}` : null },
    { id: 'cost', label: 'Cost', value: cur.cost == null ? '—' : usdPlain(cur.cost), note: cur.cost == null ? 'no prices for these models' : ov.billed ? 'as billed' : 'estimated', tone: costUp ? 'warn' : 'neutral', usual: prev.cost ? `was ${usdPlain(prev.cost)}` : null },
  ];
  return { used, health, headline, summary, vitals, month, timeline: ov.points.map((p) => ({ t: p.t, calls: p.calls, failed: p.failed, cost: p.cost })), bucketMs: ov.bucketMs, money, problems, todo };
}

const usdPlain = (v: number) => (v >= 100 ? `$${Math.round(v).toLocaleString('en-US')}` : v >= 0.995 ? `$${v.toFixed(2)}` : v >= 0.01 ? `$${v.toFixed(2)}` : v > 0 ? '< $0.01' : '$0');

/** Home's AI line: calls, failures and cost in the window (0.30.5). Null when the project makes no LLM calls. */
function aiTile(db: Db, w: Q.Window): SimpleHome['ai'] {
  if (!db.get<{ x: number }>('SELECT EXISTS(SELECT 1 FROM llm_calls) x')!.x) return null;
  const t = LLM.usage(db, { from: w.from, to: w.to, service: w.service, env: w.env, tenant: w.tenant, tenantGuessed: w.tenantGuessed, user: w.user }).total;
  const pct = t.calls ? (t.failed / t.calls) * 100 : 0;
  const tone: Tone = !t.calls ? 'neutral' : pct >= 5 ? 'bad' : pct >= 1 ? 'warn' : 'good';
  return { calls: t.calls, failed: t.failed, cost: t.cost, tone, note: !t.calls ? 'No AI calls in this period' : pct >= 1 ? `${fmtPct(pct)} of AI calls failed` : 'AI calls are working' };
}
