import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Radar } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { Card, Spinner, ErrorBox, PageHeader, Empty, Seg } from '../components/ui';
import { AnomalyGroupCard, SIGNAL_ICON, type Anomaly, type AnomalyGroup } from '../components/Anomaly';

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
        sub="Found without rules. Every route, job, query, connection pool and app process is compared each minute with what is normal for it at this hour: the same hour on the same weekday in past weeks (or past days, on a new install). An anomaly opens after 3 minutes and closes after 5 normal ones. Anomalies that happen together (in the same app, or in apps that call each other) are grouped, in the order they started."
        right={<Seg value={state} onChange={setState} options={[{ id: 'all', label: 'In this window' }, { id: 'open', label: 'Ongoing' }]} />} />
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
    </div>
  );
}
