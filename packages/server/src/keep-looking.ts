// 0.31.5: "Let AI keep looking". When the seven checks and the questions that follow them (deeper.ts) end with no
// cause, an AI model on Obzerver's own AI connection picks what to check next, from a fixed set of checks written in
// code. The model never states a fact: every answer comes from the check that ran on the data, and its conclusion is
// shown only when every number in it appears in the results it cites. Limits: MAX_CHECKS checks, MAX_TURNS model turns,
// and a time budget. It runs on a click, for one investigation (or on its own when a setting, off by default, says so).
import type { Db } from './db.js';
import { callModel, type AiConfig, type Msg, type Part, type ToolDef } from './ai.js';
import type { Tokens } from './aiusage.js';
import type { Investigation } from './investigation.js';
import { DATA_NOTICE, cleanValue } from './untrusted.js';

export const MAX_CHECKS = 6;
const MAX_TURNS = 9;
const BUDGET_MS = 120000;

type Win = { from: number; to: number };
type State = 'found' | 'clear' | 'no_data';
interface Result { state: State; answer: string; link?: string }
export interface LookStep { id: string; check: string; args: Record<string, string>; question: string; why: string; state: State; answer: string; link?: string }
export interface KeepLooking {
  groupId: number; computed: number; model: string;
  steps: LookStep[];
  /** Shown only once verified: cites results that found something, and every number in it is in them. */
  conclusion: { text: string; cites: string[] } | null;
  /** The model's conclusion when it didn't pass the check, and why: kept so the page can say what was dropped. */
  rejected: { text: string; reason: string } | null;
  stopped: 'concluded' | 'nothing_found' | 'checks' | 'time' | 'turns' | 'error';
  error?: string;
  tokens: Tokens;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const fmtMs = (v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10} s` : `${v >= 10 ? Math.round(v) : r1(v)} ms`);
const pct = (v: number) => `${v < 0.1 && v > 0 ? r1(v * 100) : Math.round(v * 100)}%`;
const perMin = (n: number, w: Win) => n / Math.max(1, (w.to - w.from) / 60000);
const opLink = (service: string, name: string, kind = 'http') => `/operations/${kind}/${encodeURIComponent(service)}/${encodeURIComponent(name)}`;
const p95 = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]; };

// ---------------------------------------------------------------- the checks (code, not AI)

interface Ctx { db: Db; w: Win; before: Win }
interface Check { name: string; question: (a: Record<string, string>) => string; description: string; params: Record<string, { description: string; enum?: string[] }>; required: string[]; run: (c: Ctx, a: Record<string, string>) => Result }

const routeWhere = (a: Record<string, string>) => (a.route ? ' AND name = ?' : '');
const routeArgs = (a: Record<string, string>) => (a.route ? [a.route] : []);

const CHECKS: Check[] = [
  {
    name: 'compare_route', description: 'One route or job before and during the incident: calls per minute, average and p95 duration, error rate.',
    params: { service: { description: 'Service name' }, route: { description: 'Route or job name, e.g. "GET /orders/:id"' } }, required: ['service', 'route'],
    question: (a) => `How did ${a.route} change?`,
    run: ({ db, w, before }, a) => {
      const get = (x: Win) => db.all<{ duration: number; failed: number }>('SELECT duration, failed FROM traces WHERE service = ? AND name = ? AND ts >= ? AND ts <= ? LIMIT 20000', a.service, a.route, x.from, x.to);
      const b = get(before), d = get(w);
      if (d.length < 5 || b.length < 5) return { state: 'no_data', answer: `Too few calls to compare (${b.length} before, ${d.length} during).` };
      const avg = (xs: typeof d) => xs.reduce((s, r) => s + r.duration, 0) / xs.length, err = (xs: typeof d) => xs.filter((r) => r.failed).length / xs.length;
      const ab = avg(b), ad = avg(d), pb = p95(b.map((r) => r.duration)), pd = p95(d.map((r) => r.duration)), eb = err(b), ed = err(d), cb = perMin(b.length, before), cd = perMin(d.length, w);
      const moved = ad >= 1.5 * ab && ad - ab >= 20 || pd >= 1.5 * pb && pd - pb >= 50 || ed - eb >= 0.05 || cd >= 2 * cb || cd <= 0.5 * cb;
      return { state: moved ? 'found' : 'clear', answer: `${r1(cd)} calls a minute (${r1(cb)} before); average ${fmtMs(ad)} (${fmtMs(ab)}), p95 ${fmtMs(pd)} (${fmtMs(pb)}); errors ${pct(ed)} (${pct(eb)}).`, link: opLink(a.service, a.route) };
    },
  },
  {
    name: 'route_steps', description: 'Inside one route: which steps (database calls, outgoing calls, functions) take more time per request now than before.',
    params: { service: { description: 'Service name' }, route: { description: 'Route or job name' } }, required: ['service', 'route'],
    question: (a) => `Which step of ${a.route} takes longer?`,
    run: ({ db, w, before }, a) => {
      const get = (x: Win) => {
        const n = db.get<{ n: number }>('SELECT COUNT(*) n FROM traces WHERE service = ? AND name = ? AND sampled = 1 AND ts >= ? AND ts <= ?', a.service, a.route, x.from, x.to)!.n;
        const rows = db.all<{ name: string; t: number; c: number }>('SELECT s.name, SUM(s.duration) t, SUM(s.count) c FROM spans s JOIN traces t ON t.id = s.trace_row WHERE t.service = ? AND t.name = ? AND t.sampled = 1 AND t.ts >= ? AND t.ts <= ? GROUP BY s.name', a.service, a.route, x.from, x.to);
        return { n, per: new Map(rows.map((r) => [r.name, { ms: n ? r.t / n : 0, calls: n ? r.c / n : 0 }])) };
      };
      const b = get(before), d = get(w);
      if (b.n < 3 || d.n < 3) return { state: 'no_data', answer: `Too few sampled requests to compare (${b.n} before, ${d.n} during).` };
      const grew = [...d.per.entries()].map(([name, v]) => ({ name, ...v, was: b.per.get(name) ?? { ms: 0, calls: 0 } })).map((x) => ({ ...x, add: x.ms - x.was.ms })).sort((x, y) => y.add - x.add);
      const top = grew.filter((x) => x.add >= 20 && x.ms >= 1.5 * Math.max(x.was.ms, 1)).slice(0, 3);
      if (!top.length) return { state: 'clear', answer: `No step takes 20 ms more per request than before${grew[0] ? ` (the most: ${grew[0].name}, ${fmtMs(grew[0].ms)} vs ${fmtMs(grew[0].was.ms)})` : ''}.`, link: opLink(a.service, a.route) };
      return { state: 'found', answer: top.map((x) => `${x.name}: ${fmtMs(x.ms)} per request (${fmtMs(x.was.ms)} before), ${r1(x.calls)} calls (${r1(x.was.calls)})`).join('; ') + '.', link: opLink(a.service, a.route) };
    },
  },
  {
    name: 'split_by', description: 'During the incident, split a service\'s calls (optionally one route) by version, instance, tenant or user: is one of them much slower or failing more than the rest?',
    params: { service: { description: 'Service name' }, by: { description: 'What to split by', enum: ['version', 'instance', 'tenant', 'user'] }, route: { description: 'Optional route or job name' } }, required: ['service', 'by'],
    question: (a) => `Is one ${a.by} worse than the rest${a.route ? ` in ${a.route}` : ''}?`,
    run: ({ db, w }, a) => {
      const col = { version: 'version', instance: 'instance', tenant: 'tenant_id', user: 'user_id' }[a.by as 'version'];
      if (!col) return { state: 'no_data', answer: `Can't split by "${a.by}".` };
      const rows = db.all<{ k: string | null; n: number; d: number; f: number }>(`SELECT ${col} k, COUNT(*) n, AVG(duration) d, SUM(failed) f FROM traces WHERE service = ?${routeWhere(a)} AND ts >= ? AND ts <= ? GROUP BY ${col}`, a.service, ...routeArgs(a), w.from, w.to).filter((r) => r.k);
      if (rows.length < 2) return { state: 'no_data', answer: rows.length ? `Only one ${a.by} (${rows[0].k}) served in this time.` : `No calls carry a ${a.by}.` };
      const total = rows.reduce((s, r) => s + r.n, 0);
      for (const r of rows.filter((x) => x.n >= 20).sort((x, y) => y.n - x.n)) {
        const rest = rows.filter((x) => x !== r), rn = rest.reduce((s, x) => s + x.n, 0);
        const rd = rest.reduce((s, x) => s + x.d * x.n, 0) / rn, rf = rest.reduce((s, x) => s + x.f, 0) / rn, f = r.f / r.n;
        if (r.d >= 2 * rd && r.d - rd >= 30 || f - rf >= 0.1 && f >= 3 * Math.max(rf, 0.01)) return { state: 'found', answer: `${r.k}: average ${fmtMs(r.d)} and ${pct(f)} errors over ${r.n} calls (${pct(r.n / total)} of them); the rest ${fmtMs(rd)} and ${pct(rf)}.` };
      }
      const big = rows.sort((x, y) => y.n - x.n).slice(0, 3);
      return { state: 'clear', answer: `None stands out: ${big.map((r) => `${r.k} ${fmtMs(r.d)}, ${pct(r.f / r.n)} errors`).join('; ')}.` };
    },
  },
  {
    name: 'errors', description: 'Errors in a service (optionally one route) during the incident against before: new ones, and ones that grew.',
    params: { service: { description: 'Service name' }, route: { description: 'Optional route or job name' } }, required: ['service'],
    question: (a) => `Which errors are new or growing${a.route ? ` in ${a.route}` : ` in ${a.service}`}?`,
    run: ({ db, w, before }, a) => {
      const get = (x: Win) => new Map(db.all<{ fp: string; n: number }>(`SELECT fingerprint fp, COUNT(*) n FROM traces WHERE service = ?${routeWhere(a)} AND failed = 1 AND fingerprint IS NOT NULL AND ts >= ? AND ts <= ? GROUP BY fingerprint`, a.service, ...routeArgs(a), x.from, x.to).map((r) => [r.fp, r.n]));
      const b = get(before), d = get(w);
      const grew = [...d.entries()].map(([fp, n]) => ({ fp, n, was: b.get(fp) ?? 0 })).filter((x) => x.n >= 5 && x.n >= 3 * Math.max(x.was, 1) * Math.max(1, (w.to - w.from) / Math.max(1, before.to - before.from))).sort((x, y) => y.n - x.n).slice(0, 3);
      if (!grew.length) return { state: d.size ? 'clear' : 'no_data', answer: d.size ? `No error is new or growing (${[...d.values()].reduce((s, n) => s + n, 0)} errors, the same kinds as before).` : 'No errors in this time.' };
      const name = (fp: string) => { const g = db.get<{ class: string | null; message: string | null }>('SELECT class, message FROM error_groups WHERE fingerprint = ?', fp); return g ? `${g.class ?? 'Error'}: ${(g.message ?? '').slice(0, 80)}` : fp.slice(0, 12); };
      return { state: 'found', answer: grew.map((x) => `${name(x.fp)} (${x.n} during, ${x.was} before)`).join('; ') + '.', link: `/errors/${encodeURIComponent(grew[0].fp)}` };
    },
  },
  {
    name: 'outbound', description: 'Calls a service makes to other hosts (APIs, other services): which host got slower or started failing.',
    params: { service: { description: 'Service name' } }, required: ['service'],
    question: (a) => `Did a host ${a.service} calls get slower or start failing?`,
    run: ({ db, w, before }, a) => {
      const get = (x: Win) => new Map(db.all<{ host: string; n: number; d: number; e: number }>("SELECT COALESCE(host, name) host, SUM(count) n, SUM(duration) * 1.0 / SUM(count) d, SUM(error) e FROM spans WHERE service = ? AND kind = 'http' AND ts >= ? AND ts <= ? GROUP BY COALESCE(host, name)", a.service, x.from, x.to).map((r) => [r.host, r]));
      const b = get(before), d = get(w);
      if (!d.size) return { state: 'no_data', answer: `${a.service} made no outgoing calls in this time.` };
      const bad = [...d.values()].map((r) => ({ ...r, was: b.get(r.host) })).filter((r) => r.n >= 5 && r.was && (r.d >= 1.5 * r.was.d && r.d - r.was.d >= 50 || r.e / r.n - r.was.e / Math.max(r.was.n, 1) >= 0.1)).sort((x, y) => (y.d - y.was!.d) * y.n - (x.d - x.was!.d) * x.n);
      if (!bad.length) return { state: 'clear', answer: `No: ${[...d.values()].slice(0, 3).map((r) => `${r.host} ${fmtMs(r.d)}`).join(', ')}, as before.` };
      const r = bad[0];
      return { state: 'found', answer: `${r.host}: ${fmtMs(r.d)} a call (${fmtMs(r.was!.d)} before), ${pct(r.e / r.n)} failing (${pct(r.was!.e / Math.max(r.was!.n, 1))}).`, link: '/outbound' };
    },
  },
  {
    name: 'runtime', description: 'A service\'s processes before and during: CPU, memory, event-loop delay, garbage collection.',
    params: { service: { description: 'Service name' } }, required: ['service'],
    question: (a) => `Did ${a.service}'s processes strain?`,
    run: ({ db, w, before }, a) => {
      const get = (x: Win) => db.get<{ n: number; cpu: number | null; rss: number | null; el: number | null; gc: number | null }>('SELECT COUNT(*) n, AVG(cpu) cpu, MAX(rss) rss, AVG(el_p99) el, AVG(gc_ms) gc FROM runtime WHERE service = ? AND ts >= ? AND ts <= ?', a.service, x.from, x.to)!;
      const b = get(before), d = get(w);
      if (!b.n || !d.n) return { state: 'no_data', answer: `No runtime samples for ${a.service}${!d.n ? ' during the incident' : ' before it'}.` };
      const parts: string[] = [], hit: string[] = [];
      if (d.cpu != null && b.cpu != null) { parts.push(`CPU ${pct(d.cpu)} (${pct(b.cpu)} before)`); if (d.cpu - b.cpu >= 0.2) hit.push('cpu'); }
      if (d.el != null && b.el != null) { parts.push(`event-loop delay p99 ${fmtMs(d.el)} (${fmtMs(b.el)})`); if (d.el >= 2 * b.el && d.el >= 50) hit.push('el'); }
      if (d.rss != null && b.rss != null) { parts.push(`memory up to ${Math.round(d.rss / 1048576)} MB (${Math.round(b.rss / 1048576)})`); if (d.rss >= 1.25 * b.rss) hit.push('rss'); }
      if (d.gc != null && b.gc != null) { parts.push(`GC ${fmtMs(d.gc)} a sample (${fmtMs(b.gc)})`); if (d.gc >= 2 * b.gc && d.gc >= 20) hit.push('gc'); }
      return { state: hit.length ? 'found' : 'clear', answer: parts.join('; ') + '.', link: `/profiler?service=${encodeURIComponent(a.service)}` };
    },
  },
  {
    name: 'jobs', description: 'Background jobs in a service, before and during: which ran more often, longer, or failed more.',
    params: { service: { description: 'Service name' } }, required: ['service'],
    question: (a) => `Did a job in ${a.service} change?`,
    run: ({ db, w, before }, a) => {
      const get = (x: Win) => new Map(db.all<{ name: string; n: number; d: number; f: number }>("SELECT name, COUNT(*) n, AVG(duration) d, SUM(failed) f FROM traces WHERE service = ? AND kind = 'job' AND ts >= ? AND ts <= ? GROUP BY name", a.service, x.from, x.to).map((r) => [r.name, r]));
      const b = get(before), d = get(w);
      if (!d.size) return { state: 'no_data', answer: `No jobs ran in ${a.service} during the incident.` };
      for (const r of [...d.values()].sort((x, y) => y.d * y.n - x.d * x.n)) {
        const was = b.get(r.name);
        const more = perMin(r.n, w) >= 2 * perMin(was?.n ?? 0, before) && r.n >= 3, longer = was && r.d >= 1.5 * was.d && r.d - was.d >= 100;
        if (more || longer) return { state: 'found', answer: `${r.name}: ${r.n} run${r.n === 1 ? '' : 's'}, ${fmtMs(r.d)} each${was ? ` (${was.n} run${was.n === 1 ? '' : 's'}, ${fmtMs(was.d)} before)` : ', none before'}, ${r.f} failed.`, link: opLink(a.service, r.name, 'job') };
      }
      return { state: 'clear', answer: `No: ${d.size} job${d.size === 1 ? '' : 's'} ran about as often and as long as before.` };
    },
  },
];
export const CHECK_NAMES = CHECKS.map((c) => c.name);

// ---------------------------------------------------------------- verification

/** Number tokens in a text ("4.2", "60%", "2.0.0", "02:00"), without the unit. */
const numbers = (t: string) => (t.match(/\d+(?:[.,:]\d+)*/g) ?? []);

/** A conclusion counts when it cites results that found something, and every number in it is in what it cites. */
export function verifyConclusion(text: string, cites: string[], known: Map<string, { state: State | 'fact'; text: string }>): string | null {
  const ok = cites.filter((c) => known.has(c));
  if (!ok.length) return 'it cites no check that ran';
  if (!ok.some((c) => known.get(c)!.state === 'found' || known.get(c)!.state === 'fact')) return 'none of the checks it cites found anything';
  const corpus = ok.map((c) => known.get(c)!.text).join('\n');
  const missing = numbers(text).filter((n) => !corpus.includes(n));
  if (missing.length) return `${missing.slice(0, 3).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in the results it cites`;
  return null;
}

// ---------------------------------------------------------------- the loop

function brief(inv: Investigation): string {
  const L: string[] = [];
  L.push(`Incident: ${inv.title}`, `Window: ${new Date(inv.evidence.window.from).toISOString()} to ${new Date(inv.evidence.window.to).toISOString()}; "before" is ${new Date(inv.evidence.window.before.from).toISOString()} to ${new Date(inv.evidence.window.before.to).toISOString()}.`);
  L.push(`What the rules found: ${inv.summary}`);
  const members = inv.evidence.group.members.map((m) => `${m.service} · ${m.name} (${m.signal}, ${m.target})`);
  L.push('', 'What is unusual:', ...members.map((m) => `- ${m}`));
  const services = [...new Set(inv.evidence.group.members.map((m) => m.service))];
  L.push('', `Services: ${services.join(', ')}`);
  L.push('', 'Hypotheses the fixed checks weighed:', ...inv.hypotheses.map((h) => `- ${h.title}: ${h.state}${h.why ? ` (${h.why})` : ''}`));
  if (inv.deeper.steps.length) L.push('', 'Questions already asked by rules:', ...inv.deeper.steps.map((s) => `- [${s.id}] ${s.question} → ${s.answer} (${s.state})`));
  if (inv.deeper.ruledOut.length) L.push('', `Ruled out: ${inv.deeper.ruledOut.join(', ')}.`);
  L.push('', 'Facts (cite by id):', ...inv.evidence.facts.slice(0, 40).map((f) => `- [${f.id}] ${f.text}`));
  return L.join('\n').slice(0, 9000);
}

const SYSTEM = `You investigate a production incident in Obzerver, an observability tool. Fixed checks and follow-up questions written in code already ran and found no clear cause; their results are below. Your job: decide what to check next, using ONLY the check tools, one or two at a time, each chosen from what the last results showed. You never state a fact yourself: the checks are the only source of truth.

When the results show the cause, call conclude with one or two plain sentences naming it, and cite the ids of the results that show it (A1, A2 for your checks; D1, E3 for what already ran). Use only numbers that appear in the results you cite. If after a few checks nothing points at a cause, call nothing_found. At most ${MAX_CHECKS} checks.

${DATA_NOTICE}`;

const tool = (c: Check): ToolDef => ({
  name: c.name, description: c.description,
  inputSchema: { type: 'object', properties: { ...Object.fromEntries(Object.entries(c.params).map(([k, v]) => [k, { type: 'string', description: v.description, ...(v.enum ? { enum: v.enum } : {}) }])), why: { type: 'string', description: 'One short sentence: why this check, from what the results so far showed' } }, required: [...c.required, 'why'] },
});
const TOOLS: ToolDef[] = [
  ...CHECKS.map(tool),
  { name: 'conclude', description: 'The cause, when the results show it.', inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'One or two plain sentences, numbers only from the cited results' }, cites: { type: 'array', items: { type: 'string' }, description: 'Ids of the results that show it' } }, required: ['text', 'cites'] } },
  { name: 'nothing_found', description: 'Stop: the checks point at no cause.', inputSchema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } },
];

export async function keepLooking(db: Db, cfg: AiConfig, inv: Investigation, opts: { signal?: AbortSignal; now?: number; onTokens?: (t: Tokens, first: boolean) => void; budgetMs?: number } = {}): Promise<KeepLooking> {
  const started = Date.now();
  const ctx: Ctx = { db, w: { from: inv.evidence.window.from, to: inv.evidence.window.to }, before: inv.evidence.window.before };
  const out: KeepLooking = { groupId: inv.groupId, computed: opts.now ?? Date.now(), model: cfg.model, steps: [], conclusion: null, rejected: null, stopped: 'turns', tokens: { input: 0, output: 0 } };
  const known = new Map<string, { state: State | 'fact'; text: string }>();
  for (const f of inv.evidence.facts) known.set(f.id, { state: 'fact', text: f.text });
  for (const s of inv.deeper.steps) known.set(s.id, { state: s.state, text: `${s.question} ${s.answer}` });
  const msgs: Msg[] = [{ role: 'user', content: [{ type: 'text', text: `${brief(cleanValue(inv))}\n\nWhat should be checked next?` }] }];
  let first = true;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (Date.now() - started > (opts.budgetMs ?? BUDGET_MS)) { out.stopped = 'time'; break; }
    let r;
    try { r = await callModel(cfg, SYSTEM, msgs, TOOLS, opts.signal); }
    catch (e) { out.stopped = 'error'; out.error = (e as Error).message; break; }
    out.tokens.input += r.tokens.input; out.tokens.output += r.tokens.output;
    opts.onTokens?.(r.tokens, first); first = false;
    msgs.push({ role: 'assistant', content: r.parts });
    const calls = r.parts.filter((p): p is Extract<Part, { type: 'tool_call' }> => p.type === 'tool_call');
    if (!calls.length) { out.stopped = 'nothing_found'; break; }
    const results: Part[] = [];
    let done = false;
    for (const c of calls) {
      const a = Object.fromEntries(Object.entries(c.input ?? {}).map(([k, v]) => [k, String(Array.isArray(v) ? v.join(',') : v ?? '')]));
      if (c.name === 'conclude') {
        const text = String(c.input?.text ?? '').trim().slice(0, 600);
        const cites = (Array.isArray(c.input?.cites) ? c.input.cites : String(c.input?.cites ?? '').split(/[,\s]+/)).map(String).filter(Boolean);
        const why = verifyConclusion(text, cites, known);
        if (why) { out.rejected = { text, reason: why }; results.push({ type: 'tool_result', id: c.id, content: `Not accepted: ${why}. Check more, or conclude again from the results.`, isError: true }); continue; }
        out.conclusion = { text, cites: cites.filter((x) => known.has(x)) }; out.rejected = null; out.stopped = 'concluded'; done = true;
        results.push({ type: 'tool_result', id: c.id, content: 'Accepted.', isError: false });
        continue;
      }
      if (c.name === 'nothing_found') { out.stopped = 'nothing_found'; done = true; results.push({ type: 'tool_result', id: c.id, content: 'Stopped.', isError: false }); continue; }
      const check = CHECKS.find((x) => x.name === c.name);
      if (!check) { results.push({ type: 'tool_result', id: c.id, content: `No such check: ${c.name}`, isError: true }); continue; }
      if (out.steps.length >= MAX_CHECKS) { out.stopped = 'checks'; done = true; results.push({ type: 'tool_result', id: c.id, content: 'No checks left.', isError: true }); continue; }
      const missing = check.required.filter((k) => !a[k]);
      if (missing.length) { results.push({ type: 'tool_result', id: c.id, content: `Missing: ${missing.join(', ')}`, isError: true }); continue; }
      let res: Result;
      try { res = check.run(ctx, a); } catch (e) { res = { state: 'no_data', answer: `The check failed: ${(e as Error).message}` }; }
      const id = `A${out.steps.length + 1}`;
      const { why = '', ...args } = a;
      out.steps.push({ id, check: check.name, args, question: check.question(a), why: why.slice(0, 200), state: res.state, answer: res.answer, ...(res.link ? { link: res.link } : {}) });
      known.set(id, { state: res.state, text: res.answer });
      results.push({ type: 'tool_result', id: c.id, content: `[${id}] (${res.state}) ${res.answer}`, isError: false });
    }
    msgs.push({ role: 'user', content: results });
    if (done) break;
  }
  if (out.stopped === 'turns' && out.steps.length >= MAX_CHECKS) out.stopped = 'checks';
  return out;
}
