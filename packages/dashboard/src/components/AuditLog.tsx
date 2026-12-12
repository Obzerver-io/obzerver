// 0.28.2: the audit log (Obzerver Plus), in Settings → Activity: every change, sign-in and failed sign-in, searched and
// filtered, exported as CSV or JSON, kept 90 days to 3 years.
import { useEffect, useMemo, useState } from 'react';
import { Bot, Download, ScrollText, Search } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { Card, ErrorBox, Spinner } from './ui';
import { Input, Select } from './form';
import { PlusTag } from './PlusTag';
import type { ActivityEntry } from './Activity';

type Kind = 'all' | 'changes' | 'signins' | 'failed';
interface Page { entries: ActivityEntry[]; total: number; more: boolean; keepDays: number; maxKeepDays: number; oldest: number | null; people: { id: number; name: string }[]; projects: { slug: string; name: string }[] }

const RANGES: Array<[string, number | null]> = [['Last 24 hours', 1], ['Last 7 days', 7], ['Last 30 days', 30], ['Last 90 days', 90], ['Everything kept', null]];
const KEEP = [90, 180, 365, 730, 1095];
const KINDS: Array<[Kind, string]> = [['all', 'Everything'], ['changes', 'Changes'], ['signins', 'Sign-ins'], ['failed', 'Failed sign-ins']];
const keepLabel = (d: number) => (d % 365 === 0 ? `${d / 365} year${d > 365 ? 's' : ''}` : `${d} days`);

export function AuditLog() {
  const [q, setQ] = useState('');
  const [typed, setTyped] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const [user, setUser] = useState('');
  const [project, setProject] = useState('');
  const [range, setRange] = useState<number | null>(30);
  const [older, setOlder] = useState<ActivityEntry[]>([]);
  const [olderMore, setOlderMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [keepMsg, setKeepMsg] = useState('');
  // Search as you type, a moment after the last key.
  useEffect(() => { const t = setTimeout(() => setQ(typed.trim()), 300); return () => clearTimeout(t); }, [typed]);
  // `from` moves with the clock: fixed when a filter changes, so the request (and its URL) stays the same in between.
  const key = `${kind}|${q}|${user}|${project}|${range}`;
  const from = useMemo(() => (range ? Date.now() - range * 86400e3 : null), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const filters = new URLSearchParams({
    kind, ...(q ? { q } : {}), ...(user ? { user } : {}), ...(project ? { project } : {}), ...(from ? { from: String(from) } : {}),
  });
  const { data, error, reload } = useApi<Page>(`/api/audit?${filters}&limit=100`, [key]);
  useEffect(() => { setOlder([]); }, [key]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const entries = [...data.entries, ...older];
  const more = older.length ? olderMore : data.more;
  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const last = entries[entries.length - 1];
      const r = await api<Page>(`/api/audit?${filters}&limit=100&before=${last.id}`);
      setOlderMore(r.more);
      setOlder((o) => [...o, ...r.entries]);
    } finally { setLoadingMore(false); }
  };
  const projectName = (slug: string | null) => (slug ? data.projects.find((p) => p.slug === slug)?.name ?? slug : 'Account-wide');
  const exportHref = (format: 'csv' | 'json') => `/api/audit/export?${filters}&format=${format}`;
  const saveKeep = async (days: number) => {
    setKeepMsg('');
    try { await api('/api/audit/settings', { method: 'PUT', json: { keepDays: days } }); setKeepMsg('Saved.'); reload(); } catch (e) { setKeepMsg((e as Error).message); }
  };
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><ScrollText size={14} className="text-mute" />Audit log<PlusTag /></span>}
      sub={`every change, sign-in and failed sign-in: who, when, from where · ${data.total.toLocaleString()} matching`}
      right={
        <div className="flex items-center gap-2">
          <a className="btn h-7" href={exportHref('csv')} download><Download size={13} />CSV</a>
          <a className="btn h-7" href={exportHref('json')} download><Download size={13} />JSON</a>
        </div>
      }>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-line text-[12px]">
        <div className="relative">
          <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-mute" />
          <Input className="input h-7 w-[240px] pl-7 text-[12px]" placeholder="Search: issue #12, API key, 10.0.0.4…" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Search the audit log" />
        </div>
        <Select className="select h-7 w-[150px] text-[12px]" aria-label="What" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
          {KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
        <Select className="select h-7 w-[160px] text-[12px]" aria-label="Person" value={user} onChange={(e) => setUser(e.target.value)}>
          <option value="">Everyone</option>{data.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        {data.projects.length > 1 && (
          <Select className="select h-7 w-[160px] text-[12px]" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">All projects</option>{data.projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
          </Select>
        )}
        <Select className="select h-7 w-[150px] text-[12px]" aria-label="When" value={String(range ?? '')} onChange={(e) => setRange(e.target.value ? Number(e.target.value) : null)}>
          {RANGES.map(([l, d]) => <option key={l} value={String(d ?? '')}>{l}</option>)}
        </Select>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px]">
          <thead><tr className="text-mute text-left text-[11.5px]">
            <th className="font-normal px-4 py-2 w-[150px]">When</th><th className="font-normal py-2">Who and what</th>
            {data.projects.length > 1 && <th className="font-normal py-2 w-[140px]">Project</th>}<th className="font-normal py-2 pr-4 w-[130px]">From</th>
          </tr></thead>
          <tbody>
            {entries.length === 0 && <tr><td colSpan={4} className="px-4 py-6 text-mute">Nothing matches.</td></tr>}
            {entries.map((e) => (
              <tr key={e.id} className="border-t border-line align-baseline">
                <td className="px-4 py-1.5 text-mute tabular-nums whitespace-nowrap">{new Date(e.ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
                <td className={`py-1.5 ${e.action === 'auth.failed' ? 'text-[#ffb38a]' : ''}`}>
                  <span className="font-medium">{e.userName}</span> {e.text}
                  {e.via === 'mcp' && <span className="text-mute inline-flex items-center gap-1 ml-1"><Bot size={11} />via MCP</span>}
                </td>
                {data.projects.length > 1 && <td className="py-1.5 text-mute">{projectName(e.project)}</td>}
                <td className="py-1.5 pr-4 text-mute mono text-[11.5px]">{e.ip ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-t border-line text-[12px] text-mute">
        {more && <button className="btn h-7" disabled={loadingMore} onClick={loadMore}>{loadingMore ? 'Loading…' : 'Older entries'}</button>}
        <span className="ml-auto inline-flex items-center gap-2">Keep entries for
          <Select className="select h-7 w-[110px] text-[12px]" aria-label="Keep entries for" value={String(data.keepDays)} onChange={(e) => saveKeep(Number(e.target.value))}>
            {[...new Set([...KEEP, data.keepDays])].sort((a, b) => a - b).map((d) => <option key={d} value={d}>{keepLabel(d)}</option>)}
          </Select>
          {keepMsg && <span>{keepMsg}</span>}
          {data.oldest && <span>· oldest entry {new Date(data.oldest).toLocaleDateString()}</span>}
        </span>
      </div>
    </Card>
  );
}
