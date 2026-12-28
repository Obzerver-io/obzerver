// 0.31.4: investigate a forecast before it happens (server: forecast-investigation.ts). The verdict, the questions
// asked from the forecast (the same card as an incident's "Went deeper"), Fix with AI when it points at a route or a
// job, and the forecast itself with the numbered facts. "Copy investigation for AI" hands it on as Markdown.
import { useParams } from 'react-router-dom';
import { Bot, Microscope, Rocket, Sparkles, TrendingUp } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useApi } from '../lib/api';
import { useLinkQS } from '../lib/ctx';
import { askObzeri } from '../lib/mode';
import { Trail } from '../lib/trail';
import { Card, CopyButton, ErrorBox, PageHeader, Spinner, StateTag } from '../components/ui';
import { FixWithAi } from '../components/FixWithAi';
import { DeeperCard, type Deeper } from './Investigation';

interface Data extends Deeper {
  id: number; kind: string; title: string; service: string; instance: string | null; state: string; computed: number;
  forecast: { what: string; rangeWords: string; basis: string; releaseText: string | null; link: string };
  facts: Array<{ id: string; kind: string; text: string; link?: string }>;
  target: { kind: 'route' | 'job'; service: string; name: string; version: string | null; why: string } | null;
  summary: string; markdown: string; fixPrompt: string | null;
}

export default function ForecastInvestigationPage() {
  const { id } = useParams();
  const link = useLinkQS();
  const { data, error } = useApi<Data>(`/api/forecasts/${id}/investigation`, [id]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const found = data.conclusion?.confidence === 'high';
  const tag = data.conclusion ? (found ? { kind: 'good' as const, t: 'Found' } : { kind: 'warn' as const, t: 'Likely' }) : { kind: 'neutral' as const, t: data.ran ? 'No cause yet' : 'Not investigated' };
  return (
    <div className="flex flex-col gap-4">
      <Trail label={data.title} fallback={[{ path: link('/anomalies?tab=forming'), label: 'Forming' }]} />
      <PageHeader icon={<Microscope size={18} className="text-brand" />} title={data.title}
        sub={<span>Investigation before it happens · {data.service}{data.instance && data.instance !== data.service ? ` · ${data.instance}` : ''} · {data.state === 'forming' ? `forming, in ${data.forecast.rangeWords}` : 'ended'}</span>}
        right={<>
          <CopyButton className="btn h-8" label="Copy investigation for AI" icon={<Bot size={13} />} text={data.markdown} />
          <button type="button" className="btn h-8" onClick={() => askObzeri(`Explain forecast investigation ${data.id}: why is "${data.title}" heading there, and what should I change first to prevent it?`, `Forecast: ${data.title}`)}><Sparkles size={13} />Ask Obzeri</button>
        </>} />

      {/* The verdict, and the hand-off when it points at code. */}
      <section className="card p-4 flex flex-wrap items-start gap-3" style={{ borderColor: found ? 'color-mix(in srgb, #5fd38a 35%, transparent)' : undefined }}>
        <StateTag kind={tag.kind}>{tag.t}</StateTag>
        <div className="text-[14.5px] leading-snug text-ink flex-1 min-w-[240px]">{data.summary}</div>
        {data.fixPrompt && <FixWithAi prompt={data.fixPrompt} />}
      </section>

      {data.ran && <DeeperCard d={data} title="Asked from the forecast" />}

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 items-start">
        <Card title={<span className="inline-flex items-center gap-2"><TrendingUp size={14} className="text-brand" />The forecast</span>} sub={`what it heads for, in ${data.forecast.rangeWords}`}>
          <div className="flex flex-col gap-3 text-[12.5px] leading-relaxed">
            <div className="text-ink">{data.forecast.what}</div>
            <div className="text-ink2">{data.forecast.basis}</div>
            {data.forecast.releaseText && <div className="flex items-start gap-2 text-ink2"><Rocket size={13} className="text-mute mt-[3px] shrink-0" />{data.forecast.releaseText}</div>}
            <div><Link className="link" to={link(`/anomalies?tab=forming&forecast=${data.id}`)}>Open the card</Link></div>
          </div>
        </Card>
        <Card title="Evidence" sub="each answer above is one of these">
          {data.facts.length ? (
            <ol className="flex flex-col gap-1.5 text-[12.5px]">
              {data.facts.map((f) => (
                <li key={f.id} className="flex gap-2"><span className="mono text-[11px] text-mute w-6 shrink-0 mt-[2px]">{f.id}</span>
                  <span className="text-ink2">{f.text}{f.link && <Link className="link ml-1.5 text-[12px]" to={link(f.link)}>Open</Link>}</span></li>
              ))}
            </ol>
          ) : <div className="text-[12.5px] text-mute">{data.why}</div>}
        </Card>
      </div>
    </div>
  );
}
