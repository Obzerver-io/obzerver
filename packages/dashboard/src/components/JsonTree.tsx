import { useMemo, useState, type ReactNode } from 'react';
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';

/** VS Code's Dark+ colours, with its bracket-pair colours by depth. */
const C = { key: '#9cdcfe', str: '#ce9178', num: '#b5cea8', lit: '#569cd6', punct: '#8b8b9a', redacted: '#7a7a8c' };
const BRACKETS = ['#ffd700', '#da70d6', '#179fff'];
const REDACTED = /(\[REDACTED\])/g;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const isNode = (v: Json): v is Json[] | { [k: string]: Json } => v !== null && typeof v === 'object';

/** Every expandable path below the root, for "collapse all". */
function allPaths(v: Json, path = '$', out: string[] = []): string[] {
  if (!isNode(v)) return out;
  if (path !== '$') out.push(path);
  for (const [k, c] of Object.entries(v)) allPaths(c, `${path}.${k}`, out);
  return out;
}
function countNodes(v: Json): number {
  return isNode(v) ? 1 + Object.values(v).reduce((n: number, c) => n + countNodes(c), 0) : 1;
}

function Str({ s }: { s: string }) {
  const parts = JSON.stringify(s).split(REDACTED);
  return <span style={{ color: C.str }}>{parts.map((p, i) => p === '[REDACTED]' ? <span key={i} className="italic" style={{ color: C.redacted }}>{p}</span> : p)}</span>;
}
function Leaf({ v }: { v: Json }) {
  if (typeof v === 'string') return <Str s={v} />;
  if (typeof v === 'number') return <span style={{ color: C.num }}>{String(v)}</span>;
  return <span style={{ color: C.lit }}>{String(v)}</span>;
}

/**
 * A JSON value as a tree: coloured like VS Code, with a +/− box to fold each object and array. Folded nodes
 * show how many keys or items they hold. Large values start with only the top two levels open.
 */
export function JsonTree({ value, title, actions }: { value: unknown; title?: ReactNode; actions?: ReactNode }) {
  const v = value as Json;
  const paths = useMemo(() => allPaths(v), [v]);
  const [closed, setClosed] = useState<Set<string>>(() =>
    countNodes(v) <= 200 ? new Set() : new Set(paths.filter((p) => p.split('.').length > 3)));
  const toggle = (p: string) => setClosed((s) => { const n = new Set(s); if (n.has(p)) n.delete(p); else n.add(p); return n; });

  const lines: ReactNode[] = [];
  const walk = (val: Json, path: string, depth: number, key: string | null, last: boolean) => {
    const indent = { paddingLeft: `${depth * 2}ch` };
    const label = key !== null ? <><span style={{ color: C.key }}>{JSON.stringify(key)}</span><span style={{ color: C.punct }}>: </span></> : null;
    const comma = last ? null : <span style={{ color: C.punct }}>,</span>;
    if (!isNode(val)) {
      lines.push(<div key={path} className="jt-line"><span className="jt-gutter" /><span style={indent}>{label}<Leaf v={val} />{comma}</span></div>);
      return;
    }
    const arr = Array.isArray(val);
    const entries = Object.entries(val);
    const [open, close] = arr ? ['[', ']'] : ['{', '}'];
    const bc = { color: BRACKETS[depth % BRACKETS.length] };
    if (!entries.length) {
      lines.push(<div key={path} className="jt-line"><span className="jt-gutter" /><span style={indent}>{label}<span style={bc}>{open}{close}</span>{comma}</span></div>);
      return;
    }
    const isClosed = closed.has(path);
    const box = path === '$' ? <span className="jt-gutter" /> : (
      <button type="button" className="jt-gutter jt-toggle" onClick={() => toggle(path)} aria-expanded={!isClosed} aria-label={isClosed ? 'Expand' : 'Collapse'}>
        {isClosed ? '+' : '−'}
      </button>
    );
    if (isClosed) {
      const n = entries.length;
      lines.push(
        <div key={path} className="jt-line">{box}<span style={indent}>{label}
          <span style={bc}>{open}</span>
          <button type="button" className="jt-fold" onClick={() => toggle(path)}>{arr ? `${n} ${n === 1 ? 'item' : 'items'}` : `${n} ${n === 1 ? 'key' : 'keys'}`}</button>
          <span style={bc}>{close}</span>{comma}</span>
        </div>,
      );
      return;
    }
    lines.push(<div key={path} className="jt-line">{box}<span style={indent}>{label}<span style={bc}>{open}</span></span></div>);
    entries.forEach(([k, c], i) => walk(c, `${path}.${k}`, depth + 1, arr ? null : k, i === entries.length - 1));
    lines.push(<div key={`${path}/`} className="jt-line"><span className="jt-gutter" /><span style={indent}><span style={bc}>{close}</span>{comma}</span></div>);
  };
  walk(v, '$', 0, null, true);

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <div className="text-mute text-[11px] uppercase tracking-wider">{title}</div>
        <div className="flex items-center gap-0.5">
          {paths.length > 0 && <>
            <button type="button" className="btn btn-ghost h-6 px-1.5" title="Expand all" aria-label="Expand all" onClick={() => setClosed(new Set())}><ChevronsUpDown size={13} /></button>
            <button type="button" className="btn btn-ghost h-6 px-1.5" title="Collapse all" aria-label="Collapse all" onClick={() => setClosed(new Set(paths))}><ChevronsDownUp size={13} /></button>
          </>}
          {actions}
        </div>
      </div>
      <div className="code jt text-[11.5px]" role="tree">{lines}</div>
    </div>
  );
}

/** The parsed body when it's JSON, otherwise undefined. */
export function parseJson(s: string): unknown {
  try { const v = JSON.parse(s); return v !== null && typeof v === 'object' ? v : undefined; } catch { return undefined; }
}
