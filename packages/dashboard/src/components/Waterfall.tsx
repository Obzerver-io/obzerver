import { useMemo, useState, useEffect, Fragment } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronRight, ChevronDown, Database, Globe, Box, Layers, Code2, Zap, Server, AlertTriangle, Workflow, Braces, Network, Hourglass, Sparkles, Bot, Wrench, Cable } from 'lucide-react';
import { ms } from '../lib/format';
import { CopyButton } from './ui';
import { LlmDetail, usd } from './LlmDetail';

export interface WSpan {
  id: string; parentId: string | null; name: string; kind: string; start: number; duration: number; self: number;
  attrs?: Record<string, any>; error?: string; count?: number; service?: string; root?: boolean; executionId?: number;
}

export const KIND_STYLE: Record<string, { color: string; label: string; Icon: any }> = {
  request: { color: '#3987e5', label: 'Request', Icon: Server },
  job: { color: '#3987e5', label: 'Job', Icon: Workflow },
  middleware: { color: '#9085e9', label: 'Middleware', Icon: Layers },
  handler: { color: '#199e70', label: 'Handler', Icon: Zap },
  function: { color: '#d55181', label: 'Function', Icon: Box },
  custom: { color: '#c98500', label: 'Custom span', Icon: Code2 },
  db: { color: '#d95926', label: 'Database', Icon: Database },
  orm: { color: '#e08a3c', label: 'Prisma call', Icon: Database },
  http: { color: '#e66767', label: 'Outbound HTTP', Icon: Globe },
  graphql: { color: '#e86fc4', label: 'GraphQL operation', Icon: Braces },
  resolver: { color: '#b48af0', label: 'Resolver', Icon: Network },
  trpc: { color: '#4d9ee8', label: 'tRPC procedure', Icon: Cable },
  pool: { color: '#8f96a8', label: 'Waiting for a connection', Icon: Hourglass },
  llm: { color: '#2bb3c0', label: 'LLM call', Icon: Sparkles },
  // 0.25.1: steps of AI frameworks (OpenAI Agents SDK, LangChain.js, Mastra), with their model calls under them.
  agent: { color: '#7c8cf8', label: 'Agent step', Icon: Bot },
  tool: { color: '#a3a64a', label: 'Tool call', Icon: Wrench },
};

const CLAUSES = /\b(SELECT|FROM|WHERE|AND|OR|ORDER BY|GROUP BY|HAVING|LIMIT|OFFSET|INSERT INTO|VALUES|UPDATE|SET|DELETE FROM|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|ON|RETURNING|UNION)\b/g;

const MONGO = /^[\w.$-]+\.(find|aggregate|insert|update|delete|findAndModify|count|distinct|getMore|[a-zA-Z]+)\(/;
const Q = <span className="px-[3px] rounded" style={{ background: 'rgba(201,133,0,.25)', color: '#ffc85a' }}>?</span>;

/** One line of a MongoDB statement: operators ($match), field references ($total) and ? values coloured. */
function MongoLine({ text }: { text: string }) {
  return (
    <>{text.split(/(\?|\$[A-Za-z_][\w.]*)/).map((p, j) => p === '?' ? <Fragment key={j}>{Q}</Fragment>
      : p.startsWith('$') ? <span key={j} style={{ color: /^\$[a-z]+[A-Z]?\w*$/.test(p) && !/[A-Z]/.test(p.slice(1, 2)) && /^\$(match|group|sort|project|lookup|unwind|limit|skip|set|unset|inc|push|pull|addToSet|in|nin|gt|gte|lt|lte|ne|eq|and|or|not|nor|exists|regex|sum|avg|min|max|first|last|count|facet|addFields|replaceRoot|size|elemMatch|all|each|setOnInsert|rename|mul|currentDate|expr|text|search|geoNear|bucket|sample|out|merge)$/.test(p) ? '#ff6b9d' : '#7cc7ff' }}>{p}</span>
      : <Fragment key={j}>{p}</Fragment>)}</>
  );
}

/** A MongoDB statement laid out to read: chained calls on their own lines, a pipeline one stage per line. */
export function MongoStatement({ text }: { text: string }) {
  const m = /^([\w.$-]+)\.(\w+)\(/.exec(text)!;
  const lines: string[] = [];
  const head = `${m[1]}.${m[2]}(`;
  let rest = text.slice(head.length);
  if (m[2] === 'aggregate' && rest.startsWith('[')) {
    // Split the pipeline at its top-level commas.
    let depth = 0, cur = '';
    const stages: string[] = [];
    let i = 1;
    for (; i < rest.length; i++) {
      const c = rest[i];
      if (c === '{' || c === '[' || c === '(') depth++;
      if (c === '}' || c === ']' || c === ')') { if (depth === 0) break; depth--; }
      if (c === ',' && depth === 0) { stages.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    if (cur.trim()) stages.push(cur.trim());
    lines.push(`${head}[`, ...stages.map((st, k) => `  ${st}${k < stages.length - 1 ? ',' : ''}`), `])${rest.slice(i + 2)}`);
  } else {
    // The call, then each chained .sort() .limit() on its own line.
    const parts = (head + rest).split(/(?=\)\.(?:sort|skip|limit|project)\()/);
    lines.push(parts[0] + (parts.length > 1 ? ')' : ''), ...parts.slice(1).map((p, k) => `  ${p.slice(1)}${k < parts.length - 2 ? ')' : ''}`));
  }
  return (
    <div className="code !whitespace-pre-wrap">
      {lines.map((l, i) => (
        <div key={i}>{i === 0 ? <><span style={{ color: '#9cdcfe' }}>{m[1]}</span>.<span style={{ color: '#dcdcaa' }}>{m[2]}</span>(<MongoLine text={l.slice(head.length)} /></> : <MongoLine text={l} />}</div>
      ))}
    </div>
  );
}

export function Sql({ text }: { text: string }) {
  if (MONGO.test(text) && !/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(text)) return <MongoStatement text={text} />;
  const parts = text.replace(CLAUSES, '\n$1').trim().split('\n');
  return (
    <div className="code !whitespace-pre-wrap">
      {parts.map((line, i) => {
        const m = /^(SELECT|FROM|WHERE|AND|OR|ORDER BY|GROUP BY|HAVING|LIMIT|OFFSET|INSERT INTO|VALUES|UPDATE|SET|DELETE FROM|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|ON|RETURNING|UNION)\b(.*)$/.exec(line);
        const kw = m ? m[1] : '';
        const rest = m ? m[2] : line;
        const indent = ['AND', 'OR', 'ON'].includes(kw) ? '  ' : '';
        return (
          <div key={i}>{indent}{kw && <span style={{ color: '#ff6b9d' }}>{kw}</span>}
            {rest.split(/(\?)/).map((p, j) => p === '?' ? <span key={j} className="px-[3px] rounded" style={{ background: 'rgba(201,133,0,.25)', color: '#ffc85a' }}>?</span> : <Fragment key={j}>{p}</Fragment>)}
          </div>
        );
      })}
    </div>
  );
}

function order(spans: WSpan[]) {
  const kids = new Map<string | null, WSpan[]>();
  for (const s of spans) {
    const k = s.parentId ?? null;
    if (!kids.has(k)) kids.set(k, []);
    kids.get(k)!.push(s);
  }
  for (const l of kids.values()) l.sort((a, b) => a.start - b.start);
  const out: { s: WSpan; depth: number; hasKids: boolean }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const s of kids.get(parent) || []) {
      out.push({ s, depth, hasKids: (kids.get(s.id) || []).length > 0 });
      walk(s.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function Waterfall({ spans, logs = [], highlightSelf = true }: { spans: WSpan[]; logs?: { ts: number; level: string; message: string; spanId?: string }[] & any[]; highlightSelf?: boolean; }) {
  const rows = useMemo(() => order(spans), [spans]);
  const total = Math.max(1, ...spans.map((s) => s.start + s.duration));
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // ?span= opens a span (the LLM calls page links to the call itself, 0.23.1).
  const [sp] = useSearchParams();
  const [open, setOpen] = useState<string | null>(() => (sp.get('span') && spans.some((x) => x.id === sp.get('span')) ? sp.get('span') : null));
  useEffect(() => {
    const id = sp.get('span');
    if (id && open === id) setTimeout(() => document.querySelector(`[data-span="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center' }), 50);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const multiService = new Set(spans.map((s) => s.service).filter(Boolean)).size > 1;
  const maxSelf = Math.max(...spans.filter((s) => !s.root).map((s) => s.self), 0);
  const hidden = new Set<string>();
  const visible = rows.filter(({ s }) => {
    if (s.parentId && (hidden.has(s.parentId) || collapsed.has(s.parentId))) { hidden.add(s.id); return false; }
    return true;
  });
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const kindsUsed = [...new Set(spans.map((s) => s.kind))].filter((k) => KIND_STYLE[k]);
  return (
    <div className="wf-root">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-ink2 mb-2 px-1">
        {kindsUsed.map((k) => <span key={k} className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: KIND_STYLE[k].color }} />{KIND_STYLE[k].label}</span>)}
        <span className="ml-auto text-mute">Bar = total time · bright segment = self time</span>
      </div>
      <div className="wf-grid grid text-[12px]" style={{ gridTemplateColumns: 'minmax(260px, 38%) 1fr 72px 72px' }}>
        <div className="text-mute text-[10.5px] uppercase tracking-wider px-2 py-1.5 border-b border-line">Span</div>
        <div className="relative border-b border-line">
          {ticks.map((t) => <span key={t} className="absolute top-1.5 text-[10px] text-mute -translate-x-1/2" style={{ left: `${t * 100}%`, transform: t === 1 ? 'translateX(-100%)' : t === 0 ? 'none' : undefined }}>{ms(total * t)}</span>)}
          {logs.map((l: any, i: number) => (
            <span key={i} title={`${l.level.toUpperCase()} ${l.message}`} className="absolute bottom-0 w-[2px] h-2 rounded" style={{ left: `${Math.min(100, Math.max(0, (l.offset ?? 0) / total) * 100)}%`, background: l.level === 'error' ? '#d03b3b' : l.level === 'warn' ? '#fab219' : '#82829a' }} />
          ))}
        </div>
        <div className="text-mute text-[10.5px] uppercase tracking-wider px-2 py-1.5 border-b border-line text-right">Total</div>
        <div className="text-mute text-[10.5px] uppercase tracking-wider px-2 py-1.5 border-b border-line text-right">Self</div>
        {visible.map(({ s, depth, hasKids }) => {
          const st = KIND_STYLE[s.kind] || KIND_STYLE.function;
          const left = (s.start / total) * 100;
          const width = Math.max(0.3, (s.duration / total) * 100);
          const selfW = s.duration ? Math.max(0, Math.min(1, s.self / s.duration)) : 0;
          const hot = highlightSelf && !s.root && s.self === maxSelf && maxSelf > 0;
          const isOpen = open === s.id;
          return (
            <Fragment key={s.id}>
              <div data-span={s.id} className={`flex items-center gap-1 px-2 py-[5px] border-b border-[#1c1c25] cursor-pointer min-w-0 ${isOpen ? 'bg-[#1a1a24]' : 'hover:bg-[#16161e]'}`} style={{ paddingLeft: 8 + depth * 14 }} onClick={() => setOpen(isOpen ? null : s.id)}>
                {hasKids ? (
                  <button className="text-mute hover:text-ink shrink-0" onClick={(e) => { e.stopPropagation(); const n = new Set(collapsed); n.has(s.id) ? n.delete(s.id) : n.add(s.id); setCollapsed(n); }}>
                    {collapsed.has(s.id) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  </button>
                ) : <span className="w-[13px] shrink-0" />}
                <st.Icon size={12} style={{ color: st.color }} className="shrink-0" />
                <span className={`truncate ${s.kind === 'db' || s.kind === 'orm' ? 'mono text-[11.5px]' : ''}`} title={s.name}>{s.name}</span>
                {s.count && s.count > 1 && <span className="pill !text-[10px] !py-0" style={{ color: '#ffc85a', borderColor: '#5a4512' }}>×{s.count}</span>}
                {multiService && s.root && s.service && <span className="pill !text-[10px] !py-0">{s.service}</span>}
                {s.kind === 'llm' && s.attrs?.cost != null && <span className="pill !text-[10px] !py-0 tabular-nums" style={{ color: '#7fdbe4', borderColor: '#1d4a50' }}>{usd(s.attrs.cost)}</span>}
                {s.error && <AlertTriangle size={12} className="shrink-0" style={{ color: '#ff7070' }} />}
                {hot && <span className="pill !text-[10px] !py-0" style={{ color: '#ffb38a', borderColor: '#5a3322' }}>most self time</span>}
              </div>
              <div className="relative border-b border-[#1c1c25] cursor-pointer" onClick={() => setOpen(isOpen ? null : s.id)}>
                {ticks.slice(1, -1).map((t) => <span key={t} className="absolute top-0 bottom-0 w-px bg-[#1c1c26]" style={{ left: `${t * 100}%` }} />)}
                <div className="absolute top-1/2 -translate-y-1/2 h-[12px] rounded-[3px] overflow-hidden flex" style={{ left: `${left}%`, width: `${width}%`, background: `color-mix(in srgb, ${st.color} 32%, transparent)`, outline: s.error ? '1.5px solid #ff5a5a' : undefined }}>
                  <div className="h-full ml-auto" style={{ width: `${selfW * 100}%`, background: st.color }} />
                </div>
              </div>
              <div className="num px-2 py-[5px] border-b border-[#1c1c25] tabular-nums">{ms(s.duration)}</div>
              <div className="num px-2 py-[5px] border-b border-[#1c1c25] tabular-nums" style={{ color: hot ? '#ffb38a' : 'var(--color-ink2)' }}>{ms(s.self)}</div>
              {isOpen && (
                <div className="col-span-4 bg-[#111118] border-b border-line px-4 py-3" style={{ paddingLeft: 24 + depth * 14 }}>
                  <SpanDetail s={s} />
                </div>
              )}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function SpanDetail({ s }: { s: WSpan }) {
  const a = s.attrs || {};
  if (s.kind === 'llm') return <LlmDetail a={a} duration={s.duration} error={s.error} />;
  const ai = s.kind === 'agent' || s.kind === 'tool';
  const rest = Object.entries(a).filter(([k]) => !['statement', 'system', 'url', 'collapsed', 'totalMs', ...(ai ? ['input', 'output'] : [])].includes(k));
  return (
    <div className="flex flex-col gap-2.5 text-[12px]">
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-ink2">
        <span><span className="text-mute">Kind</span> {KIND_STYLE[s.kind]?.label || s.kind}</span>
        <span><span className="text-mute">Starts at</span> +{ms(s.start)}</span>
        <span><span className="text-mute">Total</span> {ms(s.duration)}</span>
        <span><span className="text-mute">Self</span> {ms(s.self)}</span>
        {s.count && s.count > 1 && <span><span className="text-mute">Repeated</span> {s.count}× (collapsed; {ms(a.totalMs)} combined)</span>}
        {a.system && <span><span className="text-mute">System</span> {a.system}</span>}
        {s.service && <span><span className="text-mute">Service</span> {s.service}</span>}
      </div>
      {s.error && <div className="text-[#ff9b9b] flex items-center gap-1.5"><AlertTriangle size={13} />{s.error}</div>}
      {a.statement && a.system !== 'redis' && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between"><span className="text-mute">Statement (values removed before sending)</span><CopyButton text={a.statement} className="btn h-6 text-[11px]" /></div>
          <Sql text={a.statement} />
        </div>
      )}
      {a.url && <div><span className="text-mute">URL</span> <span className="mono">{a.method} {a.url}</span>{a.status && <span className="ml-2 mono" style={{ color: a.status >= 500 ? '#ff7070' : '#5fd38a' }}>{a.status}</span>}</div>}
      {ai && (['input', 'output'] as const).filter((k) => a[k] != null && a[k] !== '').map((k) => (
        <div key={k} className="flex flex-col gap-1">
          <div className="flex items-center justify-between"><span className="text-mute">{k === 'input' ? 'Input' : 'Output'} (secrets and personal data scrubbed in the app)</span><CopyButton text={String(a[k])} className="btn h-6 text-[11px]" /></div>
          <pre className="mono text-[11.5px] whitespace-pre-wrap break-words bg-[#101017] border border-line rounded-md p-2 max-h-[220px] overflow-auto text-ink2">{String(a[k])}</pre>
        </div>
      ))}
      {rest.length > 0 && (
        <div className="flex flex-wrap gap-1.5">{rest.map(([k, v]) => <span key={k} className="pill mono !text-[11px]"><span className="text-mute">{k}</span>&nbsp;{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>)}</div>
      )}
    </div>
  );
}
