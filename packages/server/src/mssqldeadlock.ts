// SQL Server deadlocks (0.22.2). SQL Server already records every deadlock: its built-in system_health session keeps
// an xml_deadlock_report for each, in its event files (and, on Azure SQL Managed Instance, its ring buffer). The
// collector reads new reports on the same read-only login, so nothing is set up on the server, and reports from
// before Obzerver was connected come in too, as far back as the server keeps them.
//
// Each report becomes the sessions caught in it (the victim SQL Server ended, the statement each ran, the lock each
// held and wanted, on which table and index, at which isolation level), tied to the requests that ran them by session
// ID and time, grouped by the statements involved (the same deadlock again is one group), with what usually fixes
// the pattern it shows.
import crypto from 'node:crypto';
import type { Db } from './db.js';
import { linkSession, shapeStatement, type Link } from './mssql.js';

// ---------------------------------------------------------------- reading the reports

/**
 * New deadlock reports from system_health's event files, after the file and offset read last time (all of them the
 * first time). Also the server's offset from UTC, since the reports' own times are the server's local time.
 */
export const deadlockFileSql = (file: string | null, offset: number | null): string => {
  const f = file ? `N'${file.replace(/'/g, "''")}'` : 'NULL';
  const o = file && offset != null ? String(Math.max(0, Math.floor(offset))) : 'NULL';
  return `SELECT CAST(event_data AS nvarchar(max)) AS event_xml, file_name, file_offset,
  DATEDIFF(minute, SYSUTCDATETIME(), SYSDATETIME()) AS tz_offset_min
FROM sys.fn_xe_file_target_read_file(N'system_health*.xel', NULL, ${f}, ${o})
WHERE object_name = N'xml_deadlock_report';`;
};

/** The same from system_health's ring buffer, where its event files aren't readable (Azure SQL Managed Instance). */
export const SQL_DEADLOCKS_RING = `SELECT CAST(x.e.query('.') AS nvarchar(max)) AS event_xml, NULL AS file_name, NULL AS file_offset,
  DATEDIFF(minute, SYSUTCDATETIME(), SYSDATETIME()) AS tz_offset_min
FROM (SELECT CAST(t.target_data AS xml) AS td
  FROM sys.dm_xe_session_targets t JOIN sys.dm_xe_sessions s ON s.address = t.event_session_address
  WHERE s.name = N'system_health' AND t.target_name = N'ring_buffer') r
CROSS APPLY r.td.nodes(N'RingBufferTarget/event[@name="xml_deadlock_report"]') AS x(e);`;

// ---------------------------------------------------------------- a small XML reader (the reports' shape only)

export interface XNode { name: string; attrs: Record<string, string>; children: XNode[]; text: string }

const ENT: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e] ?? m);

/** Elements, attributes and text; comments, declarations and CDATA are handled, nothing else is needed. */
export function parseXml(xml: string): XNode {
  const root: XNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: XNode[] = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] != null) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const attrs: Record<string, string> = {};
      for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = unescape(a[2] ?? a[3] ?? '');
      const node: XNode = { name: m[3], attrs, children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6]) top.text += unescape(m[6]);
  }
  return root;
}
const find = (n: XNode, name: string): XNode | undefined => { for (const c of n.children) { if (c.name === name) return c; const d = find(c, name); if (d) return d; } return undefined; };
const kids = (n: XNode | undefined, name?: string) => (n?.children ?? []).filter((c) => !name || c.name === name);

// ---------------------------------------------------------------- the deadlock

export interface DlProcess {
  id: string; session: number | null; victim: boolean;
  statement: string | null; name: string | null;
  /** The lock it wanted (waiting for) when the deadlock was found, and on what. */
  waitMode: string | null; waitResource: string | null; waitMs: number | null;
  /** Its transaction's isolation level, in words ("read committed"). */
  isolation: string | null; database: string | null; login: string | null; host: string | null; program: string | null; pid: number | null;
  transactions: number | null;
  /** When its batch started (UTC ms): its request. */
  batchStart: number | null;
  /** Locks it held, and locks it waited for, by resource. */
  holds: Array<{ resource: string; mode: string }>; wants: Array<{ resource: string; mode: string; convert: boolean }>;
}
export interface DlResource { id: string; kind: string; object: string | null; index: string | null; mode: string | null; label: string }
export interface Deadlock { ts: number; processes: DlProcess[]; resources: DlResource[]; signature: string; title: string; pattern: Pattern; xml: string }

export type Pattern = 'opposite-order' | 'read-then-update' | 'scan' | 'serializable' | 'parallelism' | 'other';
export const PATTERN_HELP: Record<Pattern, { title: string; fix: string }> = {
  'opposite-order': { title: 'Two transactions take the same locks in opposite order',
    fix: 'Each holds a row the other one needs next. Change one code path so both touch the tables (or rows) in the same order, or change both in one statement.' },
  'read-then-update': { title: 'Read, then update the same rows in one transaction',
    fix: 'Both read the row (a shared lock), then both try to update it and wait for each other\'s shared lock. Read with WITH (UPDLOCK) so the second waits at the read, or do the read and the change in one UPDATE.' },
  scan: { title: 'A statement locks more than it needs (a scan)',
    fix: 'At least one side holds page or table locks, or scanned past rows it didn\'t need: usually a missing index on the columns in its WHERE. With an index it locks just its rows and no longer meets the other transaction.' },
  serializable: { title: 'Serializable isolation: range locks',
    fix: 'SERIALIZABLE (the default of .NET\'s TransactionScope and of some ORMs\' transactions) also locks the gaps between rows, so inserts and reads of nearby keys deadlock. Use READ COMMITTED unless the transaction really needs serializable.' },
  parallelism: { title: 'A parallel query deadlocked with itself',
    fix: 'The threads of one parallel query waited on each other (exchange events). Usually a big scan: an index, or OPTION (MAXDOP 1) on that query, avoids it.' },
  other: { title: 'Deadlock', fix: 'Keep transactions short and touch shared rows in the same order everywhere.' },
};

const iso = (s: string | undefined) => (s ? s.replace(/\s*\(\d+\)\s*$/, '').trim() : null);
const num = (s: string | undefined) => { const x = Number(s); return s != null && s !== '' && Number.isFinite(x) ? x : null; };

/** A server-local "2026-12-06T12:15:39.397" as UTC ms, with the server's offset from UTC (minutes). */
const localToUtc = (s: string | undefined, tzMin: number): number | null => {
  if (!s || s.startsWith('1900')) return null;
  const t = Date.parse(`${s.replace(' ', 'T')}Z`);
  return Number.isFinite(t) ? t - tzMin * 60000 : null;
};

const shortObject = (o: string | undefined | null) => (o ? o.split('.').slice(-2).join('.').replace(/^dbo\./, '') : null);

export function parseDeadlock(eventXml: string, tzOffsetMin: number): Deadlock | null {
  const doc = parseXml(eventXml);
  const event = find(doc, 'event');
  const dl = find(doc, 'deadlock');
  if (!dl) return null;
  const ts = Date.parse(event?.attrs.timestamp ?? '') || Date.now();
  const victims = new Set(kids(find(dl, 'victim-list'), 'victimProcess').map((v) => v.attrs.id));
  const resources: DlResource[] = [];
  const holds = new Map<string, Array<{ resource: string; mode: string }>>();
  const wants = new Map<string, Array<{ resource: string; mode: string; convert: boolean }>>();
  for (const r of kids(find(dl, 'resource-list'))) {
    const id = r.attrs.id ?? `${r.name}${resources.length}`;
    const object = r.attrs.objectname ?? null;
    const kind = r.name.replace(/lock$/, '');
    const label = r.name === 'exchangeEvent' ? 'parallel exchange' : `${shortObject(object) ?? kind}${r.attrs.indexname ? ` (${r.attrs.indexname})` : ''} ${kind === 'key' ? 'row' : kind}`;
    resources.push({ id, kind, object, index: r.attrs.indexname ?? null, mode: r.attrs.mode ?? null, label });
    for (const o of kids(find(r, 'owner-list'), 'owner')) holds.set(o.attrs.id, [...(holds.get(o.attrs.id) ?? []), { resource: id, mode: o.attrs.mode ?? '' }]);
    for (const w of kids(find(r, 'waiter-list'), 'waiter')) wants.set(w.attrs.id, [...(wants.get(w.attrs.id) ?? []), { resource: id, mode: w.attrs.mode ?? '', convert: w.attrs.requestType === 'convert' }]);
  }
  const processes: DlProcess[] = kids(find(dl, 'process-list'), 'process').map((p) => {
    const input = find(p, 'inputbuf')?.text ?? '';
    const frame = kids(find(p, 'executionStack'), 'frame').map((f) => f.text.trim()).find((t) => t && t !== 'unknown');
    const sh = shapeStatement(frame || input);
    return {
      id: p.attrs.id, session: num(p.attrs.spid), victim: victims.has(p.attrs.id), ...sh,
      waitMode: p.attrs.lockMode ?? null, waitResource: p.attrs.waitresource ?? null, waitMs: num(p.attrs.waittime),
      isolation: iso(p.attrs.isolationlevel), database: p.attrs.currentdbname ?? null, login: p.attrs.loginname ?? null, host: p.attrs.hostname ?? null,
      program: p.attrs.clientapp ?? null, pid: num(p.attrs.hostpid), transactions: num(p.attrs.trancount),
      batchStart: localToUtc(p.attrs.lastbatchstarted, tzOffsetMin), holds: holds.get(p.attrs.id) ?? [], wants: wants.get(p.attrs.id) ?? [],
    };
  });
  if (!processes.length) return null;
  const pattern = patternOf(processes, resources);
  const statements = [...new Set(processes.map((p) => p.statement ?? '?'))].sort();
  const names = [...new Set(processes.map((p) => p.name ?? 'statement'))];
  return {
    ts, processes, resources, pattern, xml: eventXml.length > 200000 ? eventXml.slice(0, 200000) : eventXml,
    signature: crypto.createHash('sha1').update(`${pattern}|${statements.join('|')}`).digest('hex').slice(0, 16),
    title: names.length === 1 ? `${names[0]} ↔ ${names[0]}` : names.join(' ↔ '),
  };
}

/** Which of the usual deadlock shapes this one is. */
export function patternOf(ps: DlProcess[], rs: DlResource[]): Pattern {
  if (rs.some((r) => r.kind === 'exchangeEvent' || r.kind === 'threadpool')) return 'parallelism';
  if (ps.some((p) => p.wants.some((w) => w.convert) || p.holds.some((h) => p.wants.some((w) => w.resource === h.resource)))) return 'read-then-update';
  if (ps.some((p) => /^serializable/i.test(p.isolation ?? '')) || ps.some((p) => /^Range/i.test(p.waitMode ?? ''))) return 'serializable';
  if (rs.some((r) => r.kind === 'page' || r.kind === 'object' || r.kind === 'rid')) return 'scan';
  if (ps.length >= 2 && ps.every((p) => p.holds.length && p.wants.length && p.wants.every((w) => !p.holds.some((h) => h.resource === w.resource)))) return 'opposite-order';
  return 'other';
}

// ---------------------------------------------------------------- keeping them

const hashOf = (xml: string) => crypto.createHash('sha1').update(xml).digest('hex');

/** Store new reports (one already stored, read again, is skipped). Returns how many were new. */
export function recordDeadlocks(db: Db, server: string, rows: Array<{ event_xml?: unknown; tz_offset_min?: unknown }>): number {
  let added = 0;
  db.tx(() => {
    for (const r of rows) {
      const xml = String(r.event_xml ?? '');
      if (!xml) continue;
      const d = parseDeadlock(xml, Number(r.tz_offset_min) || 0);
      if (!d) continue;
      const res = db.run(`INSERT OR IGNORE INTO mssql_deadlocks(server, ts, hash, signature, title, pattern, victims, processes, resources, xml)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, server, d.ts, hashOf(xml), d.signature, d.title, d.pattern,
      d.processes.filter((p) => p.victim).length, JSON.stringify(d.processes), JSON.stringify(d.resources), d.xml);
      added += res.changes;
    }
  });
  return added;
}

/** Where reading the event files got to, so the next read starts after it. */
export function saveCursor(db: Db, server: string, file: string | null, offset: number | null): void {
  db.run('UPDATE mssql_servers SET dl_file = ?, dl_offset = ? WHERE id = ?', file, offset, server);
}
export function cursorOf(db: Db, server: string): { file: string | null; offset: number | null } {
  const r = db.get<{ dl_file: string | null; dl_offset: number | null }>('SELECT dl_file, dl_offset FROM mssql_servers WHERE id = ?', server);
  return { file: r?.dl_file ?? null, offset: r?.dl_offset ?? null };
}

// ---------------------------------------------------------------- reading them back

interface Row { id: number; server: string; ts: number; signature: string; title: string; pattern: Pattern; victims: number; processes: string; resources: string }
const parse = <T>(s: string | null, d: T): T => { try { return s ? JSON.parse(s) as T : d; } catch { return d; } };

const linkProcess = (db: Db, p: DlProcess): Link | null =>
  linkSession(db, { session: p.session ?? -1, host: p.host, pid: p.pid, at: p.batchStart, statement: p.statement, running: false });

export interface DeadlockGroup {
  signature: string; title: string; pattern: Pattern; patternTitle: string; count: number; first: number; last: number; lastId: number;
  statements: string[]; objects: string[]; victimStatement: string | null;
}

const pickServer = (db: Db, server?: string | null) =>
  (server ? db.get<{ id: string }>('SELECT id FROM mssql_servers WHERE id = ?', server) : null) ?? db.get<{ id: string }>('SELECT id FROM mssql_servers ORDER BY enabled DESC, name LIMIT 1');

/** Deadlocks in the window, grouped by the statements involved, most frequent first. */
export function deadlocks(db: Db, q: { server?: string | null; from: number; to: number }): { server: string | null; total: number; groups: DeadlockGroup[] } {
  const s = pickServer(db, q.server);
  if (!s) return { server: null, total: 0, groups: [] };
  const rows = db.all<Row>('SELECT id, server, ts, signature, title, pattern, victims, processes, resources FROM mssql_deadlocks WHERE server = ? AND ts > ? AND ts <= ? ORDER BY ts DESC', s.id, q.from, q.to);
  const groups = new Map<string, DeadlockGroup>();
  for (const r of rows) {
    const g = groups.get(r.signature);
    if (g) { g.count++; g.first = Math.min(g.first, r.ts); continue; }
    const ps = parse<DlProcess[]>(r.processes, []);
    const rs = parse<DlResource[]>(r.resources, []);
    groups.set(r.signature, {
      signature: r.signature, title: r.title, pattern: r.pattern, patternTitle: PATTERN_HELP[r.pattern]?.title ?? 'Deadlock', count: 1, first: r.ts, last: r.ts, lastId: r.id,
      statements: [...new Set(ps.map((p) => p.statement ?? '?'))], objects: [...new Set(rs.map((x) => shortObject(x.object)).filter((x): x is string => !!x))],
      victimStatement: ps.find((p) => p.victim)?.statement ?? null,
    });
  }
  return { server: s.id, total: rows.length, groups: [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last) };
}

export interface DeadlockDetail {
  id: number; server: string; ts: number; title: string; pattern: Pattern; help: { title: string; fix: string };
  /** The pattern in this deadlock's own terms (which tables, in which order), when it can be said. */
  here: string | null;
  processes: Array<DlProcess & { link: Link | null }>; resources: DlResource[];
  /** The other times the same deadlock happened (newest first, up to 50). */
  others: Array<{ id: number; ts: number }>;
}

export function deadlock(db: Db, id: number): DeadlockDetail | null {
  const r = db.get<Row>('SELECT id, server, ts, signature, title, pattern, victims, processes, resources FROM mssql_deadlocks WHERE id = ?', id);
  if (!r) return null;
  const ps = parse<DlProcess[]>(r.processes, []), rs = parse<DlResource[]>(r.resources, []);
  return {
    id: r.id, server: r.server, ts: r.ts, title: r.title, pattern: r.pattern, help: PATTERN_HELP[r.pattern] ?? PATTERN_HELP.other, here: hereOf(r.pattern, ps, rs),
    processes: ps.map((p) => ({ ...p, link: linkProcess(db, p) })),
    resources: rs,
    others: db.all<{ id: number; ts: number }>('SELECT id, ts FROM mssql_deadlocks WHERE server = ? AND signature = ? AND id <> ? ORDER BY ts DESC LIMIT 50', r.server, r.signature, r.id),
  };
}

/** "Here: session 92 locked Reports, then wanted Exports; session 95 locked Exports, then wanted Reports." */
export function hereOf(pattern: Pattern, ps: DlProcess[], rs: DlResource[]): string | null {
  const obj = (id: string) => shortObject(rs.find((r) => r.id === id)?.object) ?? null;
  if (pattern === 'opposite-order') {
    const parts = ps.map((p) => { const h = obj(p.holds[0]?.resource ?? ''), w = obj(p.wants[0]?.resource ?? ''); return h && w ? `session ${p.session} locked ${h}, then wanted ${w}` : null; });
    return parts.every(Boolean) ? `Here: ${parts.join('; ')}.` : null;
  }
  if (pattern === 'read-then-update') {
    const o = [...new Set(ps.flatMap((p) => p.wants.map((w) => obj(w.resource))).filter(Boolean))];
    return o.length ? `Here: on ${o.join(', ')}, at ${ps[0]?.isolation ?? 'its'} isolation.` : null;
  }
  return null;
}

/** The raw report, as SQL Server wrote it (to open in SSMS as an .xdl file). */
export function deadlockXml(db: Db, id: number): string | null {
  const r = db.get<{ xml: string }>('SELECT xml FROM mssql_deadlocks WHERE id = ?', id);
  if (!r) return null;
  const dl = /<deadlock[\s>][\s\S]*<\/deadlock>/.exec(r.xml);
  return dl ? dl[0] : r.xml;
}

/** Deadlocks a request's statements were caught in: as the victim (its error 1205) or the one that went on. */
export function deadlocksForExecution(db: Db, executionId: number): Array<{ id: number; server: string; ts: number; victim: boolean; session: number }> {
  const spans = db.all<{ session_id: number; start: number; duration: number }>(
    "SELECT session_id, ts + COALESCE(start, 0) start, duration FROM spans WHERE trace_row = ? AND session_id IS NOT NULL AND kind = 'db'", executionId);
  if (!spans.length) return [];
  const lo = Math.min(...spans.map((x) => x.start)), hi = Math.max(...spans.map((x) => x.start + x.duration));
  const out: ReturnType<typeof deadlocksForExecution> = [];
  for (const r of db.all<Row>('SELECT id, server, ts, processes FROM mssql_deadlocks WHERE ts BETWEEN ? AND ?', lo - 5000, hi + 60000) as Row[]) {
    for (const p of parse<DlProcess[]>(r.processes, [])) {
      if (p.session != null && spans.some((s) => s.session_id === p.session && p.batchStart != null && Math.abs(s.start - p.batchStart) <= 3000)) out.push({ id: r.id, server: r.server, ts: r.ts, victim: p.victim, session: p.session });
    }
  }
  return out;
}
