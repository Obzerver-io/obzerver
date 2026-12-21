import { createPortal } from 'react-dom';
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Roll } from './Roll';
import { Check, Copy, Loader2, AlertTriangle, RefreshCw, ArrowUp, ArrowDown, Inbox, CircleAlert, CircleCheck, CircleDot, ChevronUp, ChevronDown } from 'lucide-react';
import { ago, exactTime } from '../lib/format';
import { usePhone } from '../lib/media';

export function Card({ title, sub, right, children, className = '', pad = true }: { title?: ReactNode; sub?: ReactNode; right?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={`card ${className}`}>
      {(title || right) && (
        <div className={`card-h ${pad ? '' : 'pb-3'}`}>
          <div className="flex items-center gap-2 min-w-0"><span className="flex items-center min-w-0 overflow-hidden whitespace-nowrap">{title}</span>{sub && <span className="card-sub truncate">{sub}</span>}</div>
          {right}
        </div>
      )}
      <div className={pad ? 'p-3.5' : ''}>{children}</div>
    </section>
  );
}

/** No margin of its own: every page lays its header and cards out in a column with a gap. */
export function PageHeader({ title, sub, right, icon }: { title: ReactNode; sub?: ReactNode; right?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="page-header flex items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-[19px] font-semibold tracking-tight flex items-center gap-2 min-w-0">{icon}<span className="truncate">{title}</span></h1>
        {sub && <div className="text-ink2 mt-1 text-[12.5px]">{sub}</div>}
      </div>
      {right && <div className="page-header-right flex items-center gap-2 shrink-0">{right}</div>}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return <div className="flex items-center justify-center gap-2 text-mute py-10"><Loader2 size={16} className="animate-spin" />{label || 'Loading…'}</div>;
}

export function Empty({ title, children, icon }: { title: string; children?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-10 px-6 gap-2">
      <div className="text-mute">{icon || <Inbox size={22} />}</div>
      <div className="font-medium">{title}</div>
      {children && <div className="text-mute max-w-md text-[12.5px]">{children}</div>}
    </div>
  );
}

/** Ask every page and card to load its data again (the error box's "Refresh stats"; see useApi and ctx). */
export const refreshAll = () => window.dispatchEvent(new Event('obz:refresh'));

export function ErrorBox({ error, onRetry }: { error: Error | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div className="card px-4 py-10 text-[12.5px] flex flex-col items-center justify-center gap-3 text-center" role="alert" style={{ borderColor: '#5a2328', color: '#ff9b9b' }}>
      <AlertTriangle size={20} />
      <div className="max-w-[560px]">{error.message || 'Something went wrong loading this.'}</div>
      <button type="button" className="btn mt-1" onClick={onRetry ?? refreshAll}><RefreshCw size={13} />Refresh stats</button>
    </div>
  );
}

export function Stat({ label, value, sub, deltaText, deltaDir, deltaTitle, badWhen = 'up', spark, color, onClick }: {
  label: string; value: ReactNode; sub?: ReactNode; deltaText?: string; deltaTitle?: string; deltaDir?: 'up' | 'down' | 'flat'; badWhen?: 'up' | 'down' | 'none'; spark?: number[]; color?: string; onClick?: () => void;
}) {
  const bad = deltaDir && deltaDir !== 'flat' && badWhen !== 'none' && deltaDir === badWhen;
  return (
    <div className={`card px-3.5 py-3 flex flex-col gap-1 min-w-0 transition-colors ${onClick ? 'card-click' : ''}`} onClick={onClick}
      role={onClick ? 'button' : undefined} tabIndex={onClick ? 0 : undefined} onKeyDown={onClick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } } : undefined}>
      <div className="text-mute text-[11.5px] font-medium flex items-center justify-between gap-2">
        <span className="truncate">{label}</span>
        {deltaText && (
          <span className="flex items-center gap-0.5 text-[11px]" title={deltaTitle} style={{ color: deltaDir === 'flat' || badWhen === 'none' ? 'var(--color-mute)' : bad ? '#ff8a8a' : '#5fd38a' }}>
            {deltaDir === 'up' ? <ArrowUp size={11} /> : deltaDir === 'down' ? <ArrowDown size={11} /> : null}{deltaText}
          </span>
        )}
      </div>
      <div className="flex items-end justify-between gap-2">
        <div className="text-[22px] font-semibold tracking-tight tabular-nums leading-none" style={color ? { color } : undefined}>{typeof value === 'string' || typeof value === 'number' ? <Roll text={String(value)} /> : value}</div>
        {spark && spark.length > 1 && <Spark data={spark} color={color} />}
      </div>
      {sub && <div className="text-mute text-[11px] truncate">{sub}</div>}
    </div>
  );
}

/** Tiny bar sparkline (decorative; the numbers sit next to it). */
export function Spark({ data, color = 'var(--color-s1)', w = 72, h = 22 }: { data: number[]; color?: string; w?: number; h?: number }) {
  const max = Math.max(1, ...data);
  const bw = w / data.length;
  return (
    <svg width={w} height={h} className="shrink-0" aria-hidden>
      {data.map((v, i) => {
        const bh = v ? Math.max(1.5, (v / max) * h) : 0;
        return <rect key={i} x={i * bw + 0.5} y={h - bh} width={Math.max(1, bw - 1)} height={bh} rx={1} fill={color} opacity={0.85} />;
      })}
    </svg>
  );
}

export function StatusBadge({ status }: { status: number | null | undefined }) {
  if (status == null) return <span className="text-mute">—</span>;
  const c = status >= 500 ? 'var(--color-crit)' : status >= 400 ? 'var(--color-warn)' : 'var(--color-good)';
  return <span className="mono text-[11.5px] px-1.5 py-[1px] rounded" style={{ color: c, background: `color-mix(in srgb, ${c} 14%, transparent)` }}>{status}</span>;
}

export function Method({ m }: { m?: string | null }) {
  if (!m) return null;
  const c = METHOD_COLORS;
  return <span className={`mono text-[10.5px] font-semibold inline-block shrink-0 ${GRAPHQL_METHODS.includes(m) ? 'min-w-[52px] pr-2' : 'w-[52px]'}`} style={{ color: c[m] || 'var(--color-ink2)' }}>{m}</span>;
}

export function OpName({ name, render }: { name: string; render?: (text: string) => ReactNode }) {
  const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL|QUERY|MUTATION|SUBSCRIPTION|GRPC|ACTION)\s+(.*)$/.exec(name);
  const r = render ?? ((t: string) => t);
  if (!m) return <span className="mono">{r(name)}</span>;
  // 0.26.4: some frameworks report routes without the leading slash (ASP.NET: "api/reports/{id}"). Shown with one, so
  // every path starts in the same column; the name itself (search, links) is unchanged.
  const path = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)$/.test(m[1]) && m[2] && !m[2].startsWith('/') && !m[2].startsWith('*') ? `/${m[2]}` : m[2];
  return <span className="inline-flex items-center min-w-0"><Method m={m[1]} /><span className="mono truncate">{r(path)}</span></span>;
}

/** Status: icon + label + color (never color alone). */
export function StateTag({ kind, children }: { kind: 'good' | 'warn' | 'serious' | 'crit' | 'neutral'; children: ReactNode }) {
  const map = { good: ['var(--color-good)', CircleCheck], warn: ['var(--color-warn)', CircleAlert], serious: ['var(--color-serious)', CircleAlert], crit: ['var(--color-crit)', CircleAlert], neutral: ['var(--color-mute)', CircleDot] } as const;
  const [c, Icon] = map[kind];
  return <span className="pill" style={{ color: c, borderColor: `color-mix(in srgb, ${c} 40%, transparent)`, background: `color-mix(in srgb, ${c} 10%, transparent)` }}><Icon size={11} />{children}</span>;
}

export function CopyButton({ text, label = 'Copy', className = 'btn', icon }: { text: string | (() => Promise<string> | string); label?: string; className?: string; icon?: ReactNode }) {
  const [done, setDone] = useState(false);
  return (
    <button className={className} onClick={async () => {
      const t = typeof text === 'function' ? await text() : text;
      try { await navigator.clipboard.writeText(t); } catch {
        const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
      }
      setDone(true); setTimeout(() => setDone(false), 1400);
    }}>
      {done ? <Check size={13} /> : icon ?? <Copy size={13} />}{done ? 'Copied' : label}
    </button>
  );
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: { id: T; label: ReactNode }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => <button key={o.id} className={value === o.id ? 'on' : ''} onClick={() => onChange(o.id)}>{o.label}</button>)}
    </div>
  );
}

export interface Col<T> {
  key: string;
  label: ReactNode;
  render: (row: T) => ReactNode;
  sort?: (row: T) => number | string;
  num?: boolean;
  width?: string | number;
  className?: string;
}

export function DataTable<T>({ rows, cols, onRow, initialSort, initialDir = 'desc', empty, maxHeight, rowKey, paged, resetKey, noun = 'rows' }: {
  rows: T[]; cols: Col<T>[]; onRow?: (r: T) => void; initialSort?: string; initialDir?: 'asc' | 'desc'; empty?: ReactNode; maxHeight?: number; rowKey?: (r: T, i: number) => string | number;
  /** Pages of 10, 20 or 50 rows (the choice is remembered in this browser), sorted across all rows. */
  paged?: boolean;
  /** When this changes (a filter, a tab), go back to the first page. */
  resetKey?: string;
  /** What a row is, for the note under a short list ("routes"). */
  noun?: string;
}) {
  const [sort, setSort] = useState(initialSort);
  const [dir, setDir] = useState<'asc' | 'desc'>(initialDir);
  const [size, saveSize] = usePageSize();
  const [page, setPage] = useState(0);
  const [seen, setSeen] = useState(resetKey);
  if (seen !== resetKey) { setSeen(resetKey); setPage(0); }
  const tableRef = useRef<HTMLTableElement | null>(null);
  const widths = useRef<number[] | null>(null);
  useLayoutEffect(() => {
    const t = tableRef.current;
    if (!paged || !t || t.style.tableLayout === 'fixed') return;
    const ths = [...t.querySelectorAll('thead th')] as HTMLElement[];
    const full = t.querySelectorAll('tbody tr:not(.filler)').length >= Math.min(size, rows.length) && rows.length > 0;
    if (full && ths.length) widths.current = ths.map((h) => h.getBoundingClientRect().width);
  });
  // The height of a row, measured, so the space kept for missing rows matches real ones.
  const [rowH, setRowH] = useState(41);
  const phone = usePhone();
  const measure = (el: HTMLTableRowElement | null) => { if (el) { const h = el.getBoundingClientRect().height; if (h > 0 && Math.abs(h - rowH) > 0.5) setRowH(h); } };
  const setSize = (n: number) => { saveSize(n); setPage(0); };
  const sorted = useMemo(() => {
    const c = cols.find((x) => x.key === sort);
    if (!c || !c.sort) return rows;
    const f = c.sort;
    return [...rows].sort((a, b) => {
      const x = f(a); const y = f(b);
      const r = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return dir === 'asc' ? r : -r;
    });
  }, [rows, cols, sort, dir]);
  if (!rows.length && empty && !paged) return <>{empty}</>;
  const pages = paged ? Math.max(1, Math.ceil(sorted.length / size)) : 1;
  const at = Math.min(page, pages - 1); // rows can shrink under the current page (a refresh, a filter)
  const shown = paged ? sorted.slice(at * size, at * size + size) : sorted;
  // A paged table keeps its height while its rows change: with more than one page, a full page; with one,
  // the smallest page size that holds the rows (10, 20, 50), at most the chosen size. What is left is a
  // quiet space with a note (or, with no rows, the empty message), so nothing below it jumps.
  // Phones: no space kept for missing rows (the list scrolls in its own box).
  const reserved = !paged || phone ? 0 : pages > 1 ? size : Math.min(size, PAGE_SIZES.find((n) => n >= shown.length) ?? size);
  const filler = Math.max(0, reserved - shown.length);
  // Column widths follow their content; with fewer rows than a full page they'd shift sideways. Keep the
  // widths of the last full page then (when there was one, and the columns are the same).
  const keep = paged && filler > 0 && widths.current && widths.current.length === cols.length ? widths.current : null;
  return (
    <>
    {/* Phones: the table keeps its columns and scrolls inside this box, sideways and up and down; the header row and the
        first column stay put. */}
    <div className={`overflow-auto ${phone ? 'tbl-phone' : ''}`} style={maxHeight || phone ? { maxHeight: phone ? `min(${maxHeight ? `${maxHeight}px` : '100vh'}, 68vh)` : maxHeight } : undefined}>
      <table className="tbl" ref={tableRef} style={keep ? { tableLayout: 'fixed', width: keep.reduce((a, b) => a + b, 0) } : undefined}>
        {keep && <colgroup>{keep.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>}
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c.key} style={{ width: c.width }} className={`${c.num ? 'num' : ''} ${c.sort ? 'cursor-pointer select-none hover:text-ink' : ''}`}
                onClick={!c.sort ? undefined : () => { setPage(0); if (sort === c.key) setDir(dir === 'asc' ? 'desc' : 'asc'); else { setSort(c.key); setDir('desc'); } }}>
                <span className="inline-flex items-center gap-0.5">{c.label}{sort === c.key && (dir === 'asc' ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((r, i) => (
            <tr key={rowKey ? rowKey(r, i) : i} ref={i === 0 ? measure : undefined} className={onRow ? 'clickable' : ''} onClick={onRow ? () => onRow(r) : undefined}>
              {cols.map((c) => <td key={c.key} className={`${c.num ? 'num' : ''} ${c.className || ''}`}>{c.render(r)}</td>)}
            </tr>
          ))}
          {filler > 0 && (
            <tr aria-hidden={shown.length > 0} className="filler">
              <td colSpan={cols.length} style={{ height: filler * rowH, padding: 0, borderBottom: 'none' }}>
                {!shown.length && <div className="h-full flex items-center justify-center">{empty ?? <Empty title={`No ${noun}`} />}</div>}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
    {paged && <Pager total={sorted.length} page={at} size={size} onPage={setPage} onSize={setSize} noun={noun} />}
    </>
  );
}
export const PAGE_SIZES = [10, 20, 50];

/** The page size chosen in this browser (shared by every paged list). */
export function usePageSize(): [number, (n: number) => void] {
  const [size, set] = useState<number>(() => {
    try { const v = Number(localStorage.getItem('obz.pageSize')); return PAGE_SIZES.includes(v) ? v : 20; } catch { return 20; }
  });
  return [size, (n: number) => { set(n); try { localStorage.setItem('obz.pageSize', String(n)); } catch { /* private mode */ } }];
}

/** Rows per page, "1–20 of 160", Prev / Next. */
export function Pager({ total, page, size, onPage, onSize, noun = 'rows' }: { total: number; page: number; size: number; onPage: (p: number) => void; onSize: (n: number) => void; noun?: string }) {
  const pages = Math.max(1, Math.ceil(total / size));
  return (
    <div className="pager flex items-center justify-between gap-3 px-3 pt-3 pb-1 text-[12px] text-mute">
      <div className="flex items-center gap-2">
        <span className="pager-label">Rows per page</span>
        <div className="seg" role="group" aria-label="Rows per page">
          {PAGE_SIZES.map((n) => <button key={n} type="button" className={n === size ? 'on' : ''} aria-pressed={n === size} onClick={() => onSize(n)}>{n}</button>)}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <span className="tabular-nums">{total ? `${num(page * size + 1)}–${num(Math.min(total, (page + 1) * size))} of ${num(total)}` : `0 ${noun}`}</span>
        <button type="button" className="btn h-7" disabled={page === 0} onClick={() => onPage(page - 1)}>Prev</button>
        <button type="button" className="btn h-7" disabled={page >= pages - 1} onClick={() => onPage(page + 1)}>Next</button>
      </div>
    </div>
  );
}
const num = (n: number) => n.toLocaleString('en-US');

/** Horizontal share bar, used inline in tables. */
export function ShareBar({ value, max, color = 'var(--color-s1)', w = 80 }: { value: number; max: number; color?: string; w?: number }) {
  return (
    <span className="inline-block align-middle rounded-full overflow-hidden" style={{ width: w, height: 5, background: '#22222c' }}>
      <span className="block h-full rounded-full" style={{ width: `${Math.min(100, (value / Math.max(max, 1e-9)) * 100)}%`, background: color }} />
    </span>
  );
}

export function KV({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-[12.5px]">
      {items.map(([k, v], i) => (<Fragment key={i}><dt className="text-mute">{k}</dt><dd className="min-w-0 truncate">{v}</dd></Fragment>))}
    </dl>
  );
}

export function Modal({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; wide?: boolean }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[8vh] px-4" style={{ background: 'rgba(5,5,8,.7)' }} onMouseDown={onClose}>
      <div role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} className={`card w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} shadow-2xl`} onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-line"><div className="font-semibold">{title}</div><button className="btn btn-ghost h-7 px-2" onClick={onClose}>✕</button></div>
        <div className="p-4 max-h-[75vh] overflow-auto">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-[12px]">
      <span className="text-ink2 font-medium">{label}</span>
      {children}
      {hint && <span className="text-mute text-[11px]">{hint}</span>}
    </label>
  );
}

/** Instant styled tooltip (fixed-positioned, so tables with overflow don't clip it). */
/** HTTP method colours, shared by route names and the method filter. */
export const METHOD_COLORS: Record<string, string> = { GET: '#5aa2f0', POST: '#3fbf8f', PUT: '#e0a33a', PATCH: '#c99af0', DELETE: '#f07070', QUERY: '#e86fc4', MUTATION: '#f0a35a', SUBSCRIPTION: '#6fc8e8', GRPC: '#2dd4bf', ACTION: '#f4f4f5' };
/** GraphQL requests are named after their operation type: QUERY GetOrders. */
export const GRAPHQL_METHODS = ['QUERY', 'MUTATION', 'SUBSCRIPTION'];

export function HoverTip({ tip, children, className = '', underline = 'always' }: { tip: ReactNode; children: ReactNode; className?: string; underline?: 'always' | 'hover' }) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  // Keep the tooltip on screen: near an edge it shifts in instead of being centered.
  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!el || !pos) return;
    const w = el.offsetWidth, pad = 8;
    const left = Math.min(Math.max(pos.x - w / 2, pad), window.innerWidth - w - pad);
    el.style.left = `${left}px`;
    el.style.visibility = 'visible';
  }, [pos]);
  return (
    <span className={`cursor-help decoration-dotted underline-offset-4 ${underline === 'always' ? 'underline decoration-[#55556a]' : 'hover:underline decoration-[#8a8aa0]'} ${className}`}
      onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setPos({ x: r.left + r.width / 2, y: r.top }); }}
      onMouseLeave={() => setPos(null)}>
      {children}
      {pos && createPortal(
        <span ref={tipRef} role="tooltip" className="mono fixed z-[100] -translate-y-full rounded-md border border-[#2c2c36] px-2.5 py-1.5 text-[11.5px] text-ink whitespace-nowrap shadow-2xl pointer-events-none"
          style={{ left: pos.x, top: pos.y - 6, background: 'rgba(17,17,22,.97)', visibility: 'hidden' }}>{tip}</span>,
        document.body,
      )}
    </span>
  );
}

/** "5m ago"; on hover, underlined with the full date and time in a tooltip. */
export function Ago({ ts, className = '', empty = '—' }: { ts: number | null | undefined; className?: string; empty?: ReactNode }) {
  if (!ts) return <>{empty}</>;
  return <HoverTip tip={exactTime(ts)} underline="hover" className={`whitespace-nowrap ${className}`}>{ago(ts)}</HoverTip>;
}

/** gRPC status code names, by code. */
export const GRPC_CODE_NAMES = ['OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS', 'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED'];
const RPC_FAIL = new Set(['UNKNOWN', 'DEADLINE_EXCEEDED', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS']);
/** A gRPC status code by name, coloured like HTTP's: OK green, rejections amber, failures red. */
export function RpcCode({ code, name }: { code?: number | null; name?: string }) {
  const n = name ?? (code != null ? GRPC_CODE_NAMES[code] ?? String(code) : 'none');
  const tone = n === 'OK' ? { bg: 'rgba(63,191,143,.14)', fg: '#5fd3a5' } : n === 'none' ? { bg: '#1d1d27', fg: '#8b8b9a' } : RPC_FAIL.has(n) ? { bg: 'rgba(240,112,112,.14)', fg: '#ff8a8a' } : { bg: 'rgba(224,163,58,.14)', fg: '#f0b85a' };
  return <span className="mono text-[11px] font-medium px-1.5 py-[1px] rounded" style={{ background: tone.bg, color: tone.fg }}>{n}</span>;
}

/** Database systems by display name, from the db.system values SDKs send. */
export const SYSTEM_LABELS: Record<string, string> = {
  postgres: 'PostgreSQL', postgresql: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', redis: 'Redis', mongodb: 'MongoDB',
  mssql: 'SQL Server', 'microsoft.sql_server': 'SQL Server', sqlserver: 'SQL Server', oracle: 'Oracle', sqlite: 'SQLite', cosmosdb: 'Cosmos DB',
  libsql: 'Turso (libSQL)', cockroachdb: 'CockroachDB', nextjs: 'Next.js cache',
  hazelcast: 'Hazelcast', memcached: 'Memcached', valkey: 'Valkey', dragonfly: 'Dragonfly', aerospike: 'Aerospike', couchbase: 'Couchbase', ignite: 'Apache Ignite',
};

/** ORMs and query builders by display name. */
export const ORM_LABELS: Record<string, string> = {
  prisma: 'Prisma', drizzle: 'Drizzle', typeorm: 'TypeORM', sequelize: 'Sequelize', 'mikro-orm': 'MikroORM', kysely: 'Kysely', knex: 'Knex',
};

/** "Prisma · PostgreSQL", or just the database when no ORM sent the query. */
export function dbLabel(system: string | null | undefined, orm?: string | null): string {
  const db = system ? SYSTEM_LABELS[String(system).toLowerCase()] ?? system : null;
  const o = orm ? ORM_LABELS[orm] ?? orm : null;
  return [o, db].filter(Boolean).join(' · ') || 'database';
}
