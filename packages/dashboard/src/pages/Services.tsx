import { useState } from 'react';
import { Boxes, Search } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { ms, num, pct, exactTime } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, ShareBar, Seg, Ago } from '../components/ui';
import { KIND_STYLE } from '../components/Waterfall';
import { SERIES } from '../components/charts';
import { AppFrameworks, FrameworkBadges } from '../components/Frameworks';
import { ago } from '../lib/format';
import { Input } from '../components/form';

export default function Services() {
  const win = useWin();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<'all' | 'function' | 'handler' | 'middleware' | 'custom'>('all');
  const { data, error } = useApi<any[]>(`/api/functions${win.q()}`, [win.tick]);
  const rows = (data || []).filter((r) => (kind === 'all' || r.kind === kind) && (!q || r.name.toLowerCase().includes(q.toLowerCase())));
  const maxShare = Math.max(1, ...rows.map((r) => r.share));
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Boxes size={18} className="text-brand" />} title="Services"
        sub="Time per service class method, route handler and middleware. Own time excludes awaited work (queries, HTTP calls, nested methods), so the top of this list is where your own code spends time." />
      <Apps />
      <Card pad={false} title={
        <div className="flex items-center gap-2">
          <div className="relative"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" /><Input className="input pl-8 w-[260px] h-7" placeholder="Filter by name" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <Seg value={kind} onChange={setKind} options={[{ id: 'all', label: 'All' }, { id: 'function', label: 'Class methods' }, { id: 'handler', label: 'Handlers' }, { id: 'middleware', label: 'Middleware' }, { id: 'custom', label: 'Custom spans' }]} />
        </div>
      }>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
            <DataTable rows={rows} initialSort="self" rowKey={(r: any) => r.service + r.name + r.kind}
              empty={<Empty title="No timed code yet">Handlers and middleware are timed automatically, and so are classes exported from <span className="mono">*.service.ts</span> and <span className="mono">*.repository.ts</span> files. For other files, set <span className="mono">autoInstrument</span> globs or call <span className="mono">instrument(MyClass)</span>.</Empty>}
              cols={[
                { key: 'n', label: 'Name', sort: (r: any) => r.name, render: (r: any) => { const st = KIND_STYLE[r.kind] || KIND_STYLE.function; return <span className="inline-flex items-center gap-2"><st.Icon size={12} style={{ color: st.color }} /><span className="mono text-[12px]">{r.name}</span></span>; } },
                { key: 'k', label: 'Kind', sort: (r: any) => r.kind, render: (r: any) => <span className="text-mute">{r.kind === 'function' ? 'Class method' : KIND_STYLE[r.kind]?.label}</span> },
                { key: 's', label: 'Application', sort: (r: any) => r.service, render: (r: any) => <span className="inline-flex items-center gap-2"><span className="text-ink2">{r.service}</span><AppFrameworks app={r.service} web /></span> },
                { key: 'calls', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'avgSelf', label: 'Avg own', num: true, sort: (r: any) => r.avgSelf, render: (r: any) => ms(r.avgSelf) },
                { key: 'avgTotal', label: 'Avg total', num: true, sort: (r: any) => r.avgTotal, render: (r: any) => ms(r.avgTotal) },
                { key: 'self', label: 'Own time', num: true, sort: (r: any) => r.self, render: (r: any) => ms(r.self) },
                { key: 'total', label: 'Total time', num: true, sort: (r: any) => r.total, render: (r: any) => ms(r.total) },
                { key: 'share', label: 'Share of own time', num: true, sort: (r: any) => r.share, render: (r: any) => <span className="inline-flex items-center gap-2"><span className="inline-block min-w-[44px]">{pct(r.share, 1)}</span><ShareBar value={r.share} max={maxShare} color={SERIES[4]} w={70} /></span> },
                { key: 'err', label: 'Errors', num: true, sort: (r: any) => r.errors, render: (r: any) => r.errors ? <span style={{ color: '#ff8a8a' }}>{num(r.errors)}</span> : <span className="text-mute">0</span> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}

/** Each app and what the SDK found it runs on: framework, libraries, Node, instances, environments. */
function Apps() {
  const win = useWin();
  const envs = win.meta?.environments ?? [];
  const apps = (win.meta?.services ?? []).filter((s) => !win.service || s.id === win.service)
    .filter((s) => !win.env || envs.find((e) => e.id === win.env)?.services.includes(s.id));
  if (!apps.length) return null;
  return (
    <div className="grid grid-cols-1 @3xl:grid-cols-2 @6xl:grid-cols-3 gap-3">
      {apps.map((s) => {
        const live = Date.now() - s.lastSeen < 15 * 60000;
        const inEnvs = envs.filter((e) => e.services.includes(s.id)).map((e) => e.id);
        return (
          <div key={s.id} className="card px-4 py-3 flex flex-col gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: live ? '#3ccf7a' : '#5c5c70' }} title={live ? 'Reporting' : `Last heard $<Ago ts={s.lastSeen} /> (${exactTime(s.lastSeen)})`} />
              <span className="font-medium text-[13.5px] truncate">{s.id}</span>
              <span className="flex-1" />
              <span className="text-[11.5px] text-mute shrink-0">{live ? 'reporting' : <Ago ts={s.lastSeen} />}</span>
            </div>
            <FrameworkBadges frameworks={s.frameworks} />
            <div className="text-[11.5px] text-mute truncate">{[s.node ? `Node ${s.node.replace(/^v/, '')}` : null, `${s.instances.length} instance${s.instances.length === 1 ? '' : 's'}`, inEnvs.length ? inEnvs.join(', ') : s.environment].filter(Boolean).join(' · ')}</div>
          </div>
        );
      })}
    </div>
  );
}
