import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ShieldAlert, ShieldCheck, ExternalLink, FileCode2 } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { ChangedBy } from '../components/Activity';
import { Can } from '../lib/auth';
import { useWin, useLinkQS } from '../lib/ctx';
import { num, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, Seg, StateTag, OpName, HoverTip, Ago } from '../components/ui';
import { FixWithAi } from '../components/FixWithAi';

const exact = (t: number) => new Date(t).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' });

/** Where secrets reached logs or error messages: each place to fix, how often, and a redacted example. */
export default function Secrets() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [status, setStatus] = useState<'open' | 'resolved' | 'ignored' | ''>('open');
  const { data, error, reload } = useApi<{ groups: any[]; open: number }>(`/api/secrets${win.q({ status })}`, [win.tick, status]);
  const selected = sp.get('fp');
  const detail = useApi<any>(selected ? `/api/secrets/${selected}` : null, [selected, win.tick]);
  const select = (fp: string | null) => setSp((cur) => { const n = new URLSearchParams(cur); if (fp) n.set('fp', fp); else n.delete('fp'); return n; }, { replace: true });
  const setGroupStatus = async (fp: string, s: string) => {
    await api(`/api/secrets/${fp}`, { method: 'POST', json: { status: s } });
    reload(); detail.reload();
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<ShieldAlert size={18} style={{ color: '#ff6b6b' }} />} title="Secret leaks"
        sub="Passwords, tokens, API keys, private keys and card numbers that reached a log line or an error message, or were sent to an LLM in a prompt (or came back in its response). They are redacted before storage (the value is never kept); each row is a place in your code." />

      {data && data.open > 0 && (
        <div className="rounded-xl border px-4 py-3 flex items-start gap-3" style={{ borderColor: '#6b2330', background: 'rgba(208,59,59,.10)' }}>
          <ShieldAlert size={18} className="shrink-0 mt-0.5" style={{ color: '#ff6b6b' }} />
          <div className="text-[13px] leading-relaxed">
            <b style={{ color: '#ffb0b0' }}>{data.open} place{data.open === 1 ? '' : 's'} in your code leak{data.open === 1 ? 's' : ''} secrets.</b>{' '}
            <span className="text-ink2">Fix the code, then mark it resolved. If a secret may have been exposed before it was redacted (other log sinks, stdout, a log shipper), rotate it. A secret sent to an LLM provider reached that provider: rotate it.</span>
          </div>
        </div>
      )}

      {selected && (
        <Card title={detail.data ? <span className="inline-flex items-center gap-2"><span style={{ color: '#ff9b9b' }}>{detail.data.label}</span><span className="text-mute font-normal">{SOURCE_LONG[detail.data.source] ?? 'in logs'}</span></span> : 'Leak'}
          right={<button className="btn btn-ghost h-6" onClick={() => select(null)}>Close</button>}>
          {detail.error ? <ErrorBox error={detail.error} /> : !detail.data ? <Spinner /> : (
            <div className="flex flex-col gap-4 text-[12.5px]">
              <div className="grid grid-cols-2 @lg:grid-cols-4 gap-4">
                <div><div className="text-mute">Where</div><div className="font-medium">{detail.data.service}</div><div className="text-ink2">{detail.data.operation ? <OpName name={detail.data.operation} /> : 'outside a request or job'}</div></div>
                <div><div className="text-mute">{isLlm(detail.data.source) ? 'Model' : 'Logger'}</div><div className="font-medium mono">{detail.data.logger || '—'}</div><div className="text-mute">{detail.data.detectedBy === 'sdk' ? 'Redacted by the SDK, in the process' : 'Redacted by the server, before storage'}</div></div>
                <div><div className="text-mute">Seen</div><div className="font-medium">{num(detail.data.count)} times</div><div className="text-ink2">first <Ago ts={detail.data.firstSeen} />{detail.data.firstVersion ? ` in ${detail.data.firstVersion}` : ''} · last <Ago ts={detail.data.lastSeen} /></div></div>
                <div className="flex flex-col items-start gap-1.5">
                  <div className="text-mute">Status</div>
                  <div className="flex gap-1.5">
                    <Can perm="data.triage">{detail.data.status !== 'resolved' && <button className="btn h-7" onClick={() => setGroupStatus(detail.data.fingerprint, 'resolved')}><ShieldCheck size={13} />Mark fixed</button>}
                    {detail.data.status === 'open' && <button className="btn btn-ghost h-7" onClick={() => setGroupStatus(detail.data.fingerprint, 'ignored')}>Ignore</button>}
                    {detail.data.status !== 'open' && <button className="btn btn-ghost h-7" onClick={() => setGroupStatus(detail.data.fingerprint, 'open')}>Reopen</button>}</Can>
                    {detail.data.issueId && <button className="btn btn-ghost h-7" onClick={() => nav(link(`/issues/${detail.data.issueId}`))}><ExternalLink size={12} />Issue #{detail.data.issueId}</button>}
                  </div>
                  <ChangedBy key={detail.data.status} target={`secret:${detail.data.fingerprint}`} />
                </div>
              </div>
              <div>
                <div className="text-mute mb-1">Example, as stored</div>
                <pre className="mono text-[12px] whitespace-pre-wrap break-all rounded-md border border-line px-3 py-2" style={{ background: '#101016' }}>{highlight(detail.data.sample || '')}</pre>
              </div>
              {/* 0.26.4: the line of the app's code that wrote it, and Fix with AI. */}
              <LeakLine g={detail.data} />
              <div>
                <div className="text-mute mb-1">Recent occurrences</div>
                <DataTable rows={detail.data.findings} rowKey={(f: any) => `${f.ts}${f.traceId}`} onRow={(f: any) => f.traceId && nav(link(`/traces/${f.traceId}`))} cols={[
                  { key: 't', label: 'Time', render: (f: any) => <HoverTip tip={exact(f.ts)}>{time(f.ts, true)}</HoverTip> },
                  { key: 'v', label: 'Version', render: (f: any) => <span className="mono">{f.version || '—'}</span> },
                  { key: 'i', label: 'Instance', render: (f: any) => <span className="mono text-ink2">{f.instance || '—'}</span> },
                  { key: 'c', label: 'Count', num: true, render: (f: any) => num(f.count) },
                  { key: 's', label: 'Text (redacted)', render: (f: any) => <span className="mono text-[11.5px] text-ink2 truncate inline-block max-w-[520px] align-bottom">{highlight(f.sample || '')}</span> },
                  { key: 'tr', label: 'Trace', render: (f: any) => (f.traceId ? <span className="mono text-[11.5px]" style={{ color: '#ff9cc0' }}>{f.traceId.slice(0, 8)}…</span> : <span className="text-mute">—</span>) },
                ]} />
              </div>
            </div>
          )}
        </Card>
      )}

      <Card pad={false} title={<Seg value={status} onChange={setStatus} options={[{ id: 'open', label: 'To fix' }, { id: 'resolved', label: 'Fixed' }, { id: 'ignored', label: 'Ignored' }, { id: '', label: 'All' }]} />}>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
            <DataTable rows={data.groups} initialSort="last" rowKey={(g: any) => g.fingerprint} onRow={(g: any) => select(g.fingerprint)}
              empty={<Empty title={status === 'open' ? 'No secret leaks' : 'Nothing here'} icon={<ShieldCheck size={20} className="text-[#3fb68b]" />}>
                The SDK redacts passwords, tokens, keys and card numbers before logs, errors and LLM conversations leave your process, and the server checks again on arrival. Anything that gets through shows up here with a critical alert.
              </Empty>}
              cols={[
                { key: 'r', label: 'What leaked', sort: (g: any) => g.label, render: (g: any) => (
                  <div className="flex items-center gap-2">
                    <span className="font-medium" style={{ color: g.status === 'open' ? '#ff9b9b' : undefined }}>{g.label}</span>
                    {g.status !== 'open' && <StateTag kind={g.status === 'resolved' ? 'good' : 'neutral'}>{g.status === 'resolved' ? 'fixed' : g.status}</StateTag>}
                  </div>
                ) },
                { key: 's', label: 'In', render: (g: any) => <span className="text-ink2">{SOURCE[g.source] ?? 'log line'}</span> },
                { key: 'w', label: 'Where', sort: (g: any) => `${g.service} ${g.operation}`, render: (g: any) => <div className="min-w-0"><div>{g.service}</div><div className="text-mute text-[11.5px]">{g.operation ? <OpName name={g.operation} /> : 'outside a request or job'}{g.logger ? ` · ${g.logger}` : ''}</div></div> },
                { key: 'ex', label: 'Example (redacted)', render: (g: any) => <span className="mono text-[11.5px] text-ink2 truncate inline-block max-w-[380px] align-bottom">{highlight(g.sample || '')}</span> },
                { key: 'win', label: 'In window', num: true, sort: (g: any) => g.inWindow, render: (g: any) => num(g.inWindow) },
                { key: 'c', label: 'Total', num: true, sort: (g: any) => g.count, render: (g: any) => num(g.count) },
                { key: 'first', label: 'First seen', sort: (g: any) => g.firstSeen, render: (g: any) => <span className="text-ink2"><Ago ts={g.firstSeen} />{g.firstVersion ? <span className="text-mute"> · {g.firstVersion}</span> : ''}</span> },
                { key: 'last', label: 'Last seen', sort: (g: any) => g.lastSeen, render: (g: any) => <Ago ts={g.lastSeen} className="text-ink2" /> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}

const SOURCE: Record<string, string> = { log: 'log line', error: 'error message', 'llm-prompt': 'LLM prompt', 'llm-response': 'LLM response' };
const SOURCE_LONG: Record<string, string> = { log: 'in logs', error: 'in an error message', 'llm-prompt': 'sent to an LLM in a prompt', 'llm-response': 'in an LLM response' };
const isLlm = (s: string) => s === 'llm-prompt' || s === 'llm-response';

/** Shows [REDACTED] as a red tag inside the stored text. */
function highlight(text: string) {
  const parts = text.split('[REDACTED]');
  return parts.map((p, i) => <span key={i}>{p}{i < parts.length - 1 && <span className="rounded px-1 mx-px" style={{ background: 'rgba(208,59,59,.22)', color: '#ff9b9b' }}>[REDACTED]</span>}</span>);
}

const SOURCE_WROTE: Record<string, string> = { log: 'The log call', error: 'The throw', 'llm-prompt': 'The LLM call', 'llm-response': 'The code handling the response' };

/** 0.26.4: where in the app's code the leak is written, with its source lines (redacted) and Fix with AI. */
function LeakLine({ g }: { g: any }) {
  const f = g.frame as { fn: string | null; file: string; line: number | null; context?: { start: number; lines: string[] } | null } | null;
  if (!f) {
    return (
      <div className="text-mute">
        <div className="mb-0.5">The line</div>
        <div className="text-ink2">Not known: {g.detectedBy === 'sdk' ? 'no frame of the app\'s own code was on the stack' : 'apps that send over OpenTelemetry need the code.file.path and code.line.number attributes on their logs'}. Search the code for the example's text, or the logger and route above.</div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" id="leak-line">
      <div className="flex items-center gap-2 flex-wrap leading-none">
        <span className="text-mute inline-flex items-center gap-1.5"><FileCode2 size={13} className="shrink-0" />{SOURCE_WROTE[g.source] ?? 'The line'}</span>
        <span className="mono text-[13px] text-ink">{f.file}{f.line ? `:${f.line}` : ''}</span>
        {f.fn && <span className="mono text-[12px] text-ink2">{f.fn}()</span>}
      </div>
      {f.context && f.context.lines.length > 0 && (
        <pre className="mono text-[12px] leading-[1.55] rounded-lg border border-line bg-[#0f0f14] py-2 overflow-x-auto">
          {f.context.lines.map((ln, i) => {
            const n = f.context!.start + i, hot = n === f.line;
            return (
              <div key={n} className={`flex ${hot ? 'bg-[rgba(255,61,127,.12)]' : ''}`}>
                <span className={`w-12 shrink-0 text-right pr-3 select-none tabular-nums ${hot ? 'text-brand' : 'text-mute'}`}>{n}</span>
                <span className={hot ? 'text-ink' : 'text-ink2'}>{highlight(ln || ' ')}</span>
              </div>
            );
          })}
        </pre>
      )}
      <div>
        {g.fixBlocked ? <span className="text-[12.5px] text-warn inline-flex items-center gap-1.5"><ShieldAlert size={14} />No Fix with AI: this text contains instructions addressed to an AI. Read it yourself.</span>
          : g.fixPrompt ? <FixWithAi prompt={g.fixPrompt} /> : null}
      </div>
    </div>
  );
}
