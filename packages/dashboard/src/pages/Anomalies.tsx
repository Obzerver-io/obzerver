import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Radar } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { Card, Spinner, ErrorBox, PageHeader, Empty, Seg } from '../components/ui';
import { AnomalyRow, SIGNAL_ICON, type Anomaly } from '../components/Anomaly';

const SIGNALS: [Anomaly['signal'], string][] = [
  ['latency', 'Slower'], ['errors', 'More failures'], ['traffic', 'Traffic'], ['rate_limited', '429s'], ['query_latency', 'Query regressions'], ['pool_wait', 'Connection waits'],
];

export default function Anomalies() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const [state, setState] = useState<'all' | 'open'>('all');
  const signal = sp.get('signal') || '';
  const focus = Number(sp.get('id')) || null;
  const { data, error } = useApi<Anomaly[]>(`/api/anomalies${win.q({ state: state === 'open' ? 'open' : '' })}`, [win.tick, state]);
  useEffect(() => { if (focus && data) document.getElementById(`anomaly-${focus}`)?.scrollIntoView({ block: 'center' }); }, [focus, data]);
  const setSignal = (s: string) => { const n = new URLSearchParams(sp); if (s && s !== signal) n.set('signal', s); else n.delete('signal'); setSp(n, { replace: true }); };
  const rows = (data || []).filter((a) => !signal || a.signal === signal);
  const open = rows.filter((a) => a.state === 'open');
  const past = rows.filter((a) => a.state !== 'open');
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Radar size={18} className="text-brand" />} title="Anomalies"
        sub="Found without rules. Every route, job, query and connection pool is compared each minute with what is normal for it at this hour: the same hour on the same weekday in past weeks (or past days, on a new install). An anomaly opens after 3 minutes and closes after 5 normal ones."
        right={<Seg value={state} onChange={setState} options={[{ id: 'all', label: 'In this window' }, { id: 'open', label: 'Ongoing' }]} />} />
      <div className="flex flex-wrap items-center gap-1.5">
        {SIGNALS.map(([id, label]) => {
          const Icon = SIGNAL_ICON[id];
          const n = (data || []).filter((a) => a.signal === id).length;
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
          {open.length > 0 && <Card pad={false} title={`Ongoing · ${open.length}`}>{open.map((a) => <AnomalyRow key={a.id} a={a} highlight={a.id === focus} />)}</Card>}
          {past.length > 0 && <Card pad={false} title={`Over · ${past.length}`} sub="ended in this window">{past.map((a) => <AnomalyRow key={a.id} a={a} highlight={a.id === focus} />)}</Card>}
        </>
      )}
    </div>
  );
}
