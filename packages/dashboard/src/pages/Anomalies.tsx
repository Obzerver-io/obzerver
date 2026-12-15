import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Radar, TrendingUp } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { Card, Spinner, ErrorBox, PageHeader, Empty, Seg } from '../components/ui';
import { AnomalyGroupCard, SIGNAL_ICON, type Anomaly, type AnomalyGroup } from '../components/Anomaly';
import { FormingTab, type ForecastList } from '../components/Forecast';

const SIGNALS: [Anomaly['signal'], string][] = [
  ['latency', 'Slower'], ['errors', 'More failures'], ['traffic', 'Traffic'], ['rate_limited', '429s'], ['query_latency', 'Query regressions'], ['pool_wait', 'Connection waits'],
  ['cpu', 'CPU'], ['event_loop', 'Event loop'], ['memory', 'Memory'],
];

export default function Anomalies() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const [state, setState] = useState<'all' | 'open'>('all');
  const signal = sp.get('signal') || '';
  const focus = Number(sp.get('id')) || null;
  // 0.30.0: two tabs: what is unusual now, and what is heading for a limit (forecasts).
  const tab: 'now' | 'forming' = sp.get('tab') === 'forming' ? 'forming' : 'now';
  const forecastFocus = Number(sp.get('forecast')) || null;
  const fc = useApi<ForecastList>('/api/forecasts', [win.tick]);
  const setTab = (t: 'now' | 'forming') => { if (t === tab) return; const n = new URLSearchParams(sp); if (t === 'forming') n.set('tab', 'forming'); else n.delete('tab'); n.delete('forecast'); setSp(n, { replace: true }); };
  useEffect(() => { if (forecastFocus && tab === 'forming') setTimeout(() => document.getElementById(`forecast-${forecastFocus}`)?.scrollIntoView({ block: 'center' }), 50); }, [forecastFocus, tab, fc.data]);
  const { data, error } = useApi<AnomalyGroup[]>(`/api/anomalies/groups${win.q({ state: state === 'open' ? 'open' : '' })}`, [win.tick, state]);
  useEffect(() => { if (focus && data) document.getElementById(`anomaly-${focus}`)?.scrollIntoView({ block: 'center' }); }, [focus, data]);
  const setSignal = (s: string) => { const n = new URLSearchParams(sp); if (s && s !== signal) n.set('signal', s); else n.delete('signal'); setSp(n, { replace: true }); };
  const all = (data || []).flatMap((g) => g.members);
  const rows = (data || []).filter((g) => !signal || g.members.some((m) => m.signal === signal));
  const open = rows.filter((g) => g.state === 'open');
  const past = rows.filter((g) => g.state !== 'open');
  const count = (list: AnomalyGroup[]) => { const n = list.reduce((a, g) => a + g.members.length, 0); return n === list.length ? `${n}` : `${n} in ${list.length} group${list.length === 1 ? '' : 's'}`; };
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Radar size={18} className="text-brand" />} title="Anomalies"
        sub={
          // Both descriptions in the same cell (the inactive one invisible), so the header is as tall as the longer one
          // on either tab and the tabs below don't jump when switching.
          <span className="grid">
            {([['now', 'Found without rules. Every route, job, query, connection pool and app process is compared each minute with what is normal for it at this hour: the same hour on the same weekday in past weeks (or past days, on a new install). An anomaly opens after 3 minutes and closes after 5 normal ones. Anomalies that happen together (in the same app, or in apps that call each other) are grouped, in the order they started.'], ['forming', 'Forecasts: what will hit a limit if nothing changes, before it does. Memory per instance (toward its heap or container limit), connection-pool waits (toward a second), job queues (toward 15 minutes of waiting), .NET thread pools (toward starvation), errors that keep growing, SLO error budgets (at the current burn), LLM budgets (Plus), Obzerver\'s own disk and CPU at the busiest hours (day over day) are checked every 5 minutes. A steady trend is projected to the limit, with how sure it is; with too little data it says so instead of guessing.']] as const).map(([k, text]) => (
              <span key={k} style={{ gridArea: '1 / 1' }} className={tab === k ? '' : 'invisible'} aria-hidden={tab !== k}>{text}</span>
            ))}
          </span>
        }
        right={<span className={tab === 'now' ? '' : 'invisible pointer-events-none'} aria-hidden={tab !== 'now'}><Seg value={state} onChange={setState} options={[{ id: 'all', label: 'In this window' }, { id: 'open', label: 'Ongoing' }]} /></span>} />
      <div className="flex flex-wrap gap-2 -mt-1" role="tablist" aria-label="Anomalies">
        {([['now', 'Unusual now', Radar, rows.length ? count(rows) : null], ['forming', 'Forming', TrendingUp, fc.data?.forming.length || null]] as const).map(([k, label, Icon, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
            className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${tab === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
            <Icon size={14} className={tab === k ? 'text-brand' : 'text-mute'} />{label}
            {n != null && <span className={`text-[11px] font-medium px-1.5 rounded-full tabular-nums ${tab === k ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute group-hover:bg-[#2a2a37] group-hover:text-ink2'}`}>{n}</span>}
          </button>
        ))}
      </div>
      {tab === 'forming' ? <FormingTab focus={forecastFocus} /> : <>
      <div className="flex flex-wrap items-center gap-1.5">
        {SIGNALS.map(([id, label]) => {
          const Icon = SIGNAL_ICON[id];
          const n = all.filter((a) => a.signal === id).length;
          const on = signal === id;
          return (
            <button key={id} type="button" onClick={() => setSignal(id)} aria-pressed={on}
              className={`inline-flex items-center gap-1.5 h-[28px] px-2.5 rounded-full border text-[12px] transition-colors ${on ? 'border-brand/70 bg-brand/15 text-ink' : 'border-line2 hover:border-[#3a3a48] text-ink2'} ${!n && !on ? 'opacity-45' : ''}`}>
              <Icon size={12} />{label}<span className="text-mute tabular-nums text-[11px]">{n}</span>
            </button>
          );
        })}
      </div>
      {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : !rows.length ? (
        <Card><Empty title={signal || state === 'open' ? 'Nothing unusual of this kind' : 'Nothing unusual in this window'} icon={<span className="text-[18px]">✓</span>}>
          Each minute, the last 15 minutes are compared with the usual numbers for this hour. A new install starts comparing after about 6 hours of data, and learns each weekday after 3 weeks.
        </Empty></Card>
      ) : (
        <>
          {open.length > 0 && <div className="flex flex-col gap-3"><div className="text-[12.5px] font-semibold">Ongoing · {count(open)}</div>{open.map((g) => <AnomalyGroupCard key={g.id} g={g} focus={focus} />)}</div>}
          {past.length > 0 && <div className="flex flex-col gap-3"><div className="text-[12.5px] font-semibold">Over · {count(past)} <span className="text-mute font-normal">ended in this window</span></div>{past.map((g) => <AnomalyGroupCard key={g.id} g={g} focus={focus} />)}</div>}
        </>
      )}
      </>}
    </div>
  );
}
