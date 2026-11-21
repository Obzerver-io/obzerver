import type { ReactNode } from 'react';
import { LineChart, ChevronRight } from 'lucide-react';
import { useApi } from '../../lib/api';
import { useWin } from '../../lib/ctx';
import { useOpenAdvanced } from '../../lib/mode';
import { ms, num, pct } from '../../lib/format';
import { Spinner, ErrorBox } from '../../components/ui';
import { TimeChart, Legend, SERIES, STATUS, withBand, usualSeries, type SeriesDef } from '../../components/charts';
import { RANGE_WORDS, TONE_ICON, type Tone } from './shared';

/** Four charts anyone can read: how many, how fast, how many failed, how hard the server works. */
export default function SimpleMetrics() {
  const win = useWin();
  const openAdvanced = useOpenAdvanced();
  const ov = useApi<any>(`/api/overview${win.q()}`, [win.tick]);
  const rt = useApi<any[]>(`/api/runtime${win.q()}`, [win.tick]);
  const custom = useApi<any[]>(`/api/metrics${win.q()}`, [win.tick]);
  if (ov.error) return <ErrorBox error={ov.error} />;
  if (!ov.data) return <Spinner />;
  const d = ov.data;
  const k = d.kpis;
  const usual = k.usual && k.usual.requests >= 50 ? k.usual : null;
  const pts = withBand(d.series.points, d.band);
  const u = usualSeries(d.band);
  const words = RANGE_WORDS[win.range] || 'this period';

  const traffic: SeriesDef[] = [{ key: 'count', label: 'Requests', color: SERIES[0], type: 'bar' }, ...(u ? [{ ...u.calls, label: 'Usual' }] : [])];
  const speed: SeriesDef[] = [...(u ? [{ ...u.p95, label: 'Normal range' }] : []), { key: 'p95', label: 'Slowest 5%', color: SERIES[1], type: 'line' }, { key: 'avg', label: 'Average', color: SERIES[2], type: 'line' }];
  const errors: SeriesDef[] = [{ key: 's5xx', label: 'Failed (server errors)', color: STATUS.crit, type: 'bar', stack: 'e' }, { key: 's4xx', label: 'Rejected (bad requests)', color: STATUS.warn, type: 'bar', stack: 'e' }];

  // Server load: the busiest instance at each moment (what decides whether the app slows down).
  const loadPts = new Map<number, { t: number; cpu: number | null; mem: number | null }>();
  for (const inst of rt.data || []) for (const p of inst.points) {
    const x = loadPts.get(p.t) || { t: p.t, cpu: null, mem: null };
    if (p.cpuUtil != null) x.cpu = Math.max(x.cpu ?? 0, p.cpuUtil);
    if (p.memUtil != null) x.mem = Math.max(x.mem ?? 0, p.memUtil);
    loadPts.set(p.t, x);
  }
  const load = [...loadPts.values()].sort((a, b) => a.t - b.t);
  const lastLoad = load[load.length - 1];
  const loadSeries: SeriesDef[] = [{ key: 'cpu', label: 'CPU', color: SERIES[0], type: 'line' }, { key: 'mem', label: 'Memory', color: SERIES[6], type: 'line' }];
  const worst = Math.max(lastLoad?.cpu ?? 0, lastLoad?.mem ?? 0);

  const trafficX = usual?.requests ? k.requests / usual.requests : null;
  const slowX = usual?.p95 && k.p95 ? k.p95 / usual.p95 : null;
  const failTone: Tone = k.requests >= 20 && k.failureRate >= 5 ? 'bad' : k.failureRate >= 1 && k.failed >= 3 ? 'warn' : 'good';

  const names = [...new Set((custom.data || []).map((m) => m.name))];
  return (
    <div className="@container flex flex-col gap-5">
      <div>
        <h1 className="text-[24px] font-semibold tracking-tight flex items-center gap-2.5"><LineChart size={22} className="text-brand" />Metrics</h1>
        <p className="text-ink2 mt-1 text-[14px]">How your app did over {words}{usual ? ', next to what is normal for this time' : ''}.</p>
      </div>
      <div className="grid grid-cols-1 @4xl:grid-cols-2 gap-5">
        <MetricCard title="Traffic" what="How many requests your app handled." value={num(k.requests)} unit="requests"
          status={trafficX == null ? { tone: 'neutral', text: k.rpm ? `About ${num(k.rpm)} a minute` : 'No requests yet' } : trafficX >= 1.5 ? { tone: 'neutral', text: `${trafficX.toFixed(1)}× busier than usual` } : trafficX <= 0.67 ? { tone: 'warn', text: `${Math.round((1 - trafficX) * 100)}% quieter than usual` } : { tone: 'good', text: 'About as busy as usual' }}
          series={traffic}><TimeChart data={pts} series={traffic} height={190} zoom={false} fmt={(v) => num(v)} /></MetricCard>
        <MetricCard title="Speed" what="How long requests take. Lower is better; the slowest 5% is what unhappy users feel." value={ms(k.p95)} unit="slowest 5%"
          status={k.p95 == null ? { tone: 'neutral', text: 'Nothing to time yet' } : slowX != null && slowX >= 1.4 ? { tone: 'warn', text: `Slower than usual (normally ${ms(usual!.p95)})` } : k.p95 >= 1500 ? { tone: 'warn', text: 'On the slow side' } : { tone: 'good', text: usual?.p95 ? `Normal (usually ${ms(usual.p95)})` : 'Fast' }}
          series={speed}><TimeChart data={pts} series={speed} height={190} zoom={false} fmt={(v) => ms(v)} yFmt={(v) => (v >= 1000 ? `${+(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`)} /></MetricCard>
        <MetricCard title="Errors" what="Requests that failed because of your server (red), and requests your app rejected, like a wrong password or a missing page (yellow)." value={pct(k.failureRate)} unit="failed"
          status={{ tone: failTone, text: k.failed ? `${num(k.failed)} failed, ${num(k.clientErrors)} rejected` : 'No server errors' }}
          series={errors}><TimeChart data={pts} series={errors} height={190} zoom={false} fmt={(v) => num(v)} /></MetricCard>
        <MetricCard title="Server load" what="How much of its CPU and memory your app uses. Near 100% it slows down or restarts." value={lastLoad ? `${Math.round(worst)}%` : '—'} unit="busiest"
          status={!lastLoad ? { tone: 'neutral', text: 'No server stats yet' } : worst >= 90 ? { tone: 'bad', text: 'Close to the limit' } : worst >= 75 ? { tone: 'warn', text: 'Busy' } : { tone: 'good', text: 'Plenty of room' }}
          series={loadSeries}>{rt.data ? <TimeChart data={load} series={loadSeries} height={190} zoom={false} fmt={(v) => `${Math.round(v)}%`} yDomain={[0, 'auto']} /> : <Spinner />}</MetricCard>
      </div>
      {names.length > 0 && (
        <section className="card p-5 flex flex-col gap-3">
          <div className="flex items-center gap-2"><h2 className="text-[16px] font-semibold">Your own numbers</h2><span className="text-mute text-[12.5px]">counters and gauges your code reports</span></div>
          <div className="grid grid-cols-2 @lg:grid-cols-3 @5xl:grid-cols-4 gap-3">
            {names.slice(0, 12).map((n) => {
              const rows = (custom.data || []).filter((m) => m.name === n);
              const total = rows.reduce((a, m) => a + (m.type === 'counter' ? m.count ?? 0 : 0), 0);
              return (
                <button key={n} className="text-left rounded-xl border border-line hover:border-line2 bg-[#111118] px-3.5 py-3 group" onClick={() => openAdvanced('/metrics')}>
                  <div className="mono text-[11.5px] text-ink2 truncate">{n}</div>
                  <div className="text-[20px] font-semibold mt-1 tabular-nums">{rows[0]?.type === 'counter' ? num(total) : num(rows[0]?.avg)}</div>
                  <div className="text-[11px] text-mute flex items-center gap-1">{rows[0]?.type === 'counter' ? 'total' : 'average'}<ChevronRight size={11} className="opacity-0 group-hover:opacity-100" /></div>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

function MetricCard({ title, what, value, unit, status, series, children }: { title: string; what: string; value: string; unit: string; status: { tone: Tone; text: string }; series: SeriesDef[]; children: ReactNode }) {
  const Icon = TONE_ICON[status.tone];
  return (
    <section className="card p-5 flex flex-col gap-3 min-w-0">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-[16px] font-semibold">{title}</h2>
          <p className="text-mute text-[12.5px] mt-0.5 leading-snug">{what}</p>
        </div>
        <div className="text-right shrink-0">
          <div className="text-[24px] font-semibold tabular-nums leading-tight">{value}</div>
          <div className="text-[11.5px] text-mute">{unit}</div>
        </div>
      </div>
      <div className={`tone-${status.tone} flex items-center gap-1.5 text-[12.5px] font-medium`} style={{ color: 'var(--tone)' }}><Icon size={14} />{status.text}</div>
      {children}
      <Legend series={series} />
    </section>
  );
}
