import { useState } from 'react';
import { Settings as SettingsIcon, Plus, Trash2, KeyRound, History } from 'lucide-react';
import { api, useApi, currentProject } from '../lib/api';
import { ago, bytes, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, CopyButton, Seg, DataTable } from '../components/ui';
import { IntegrationsSummary } from './Integrations';
import { useLinkQS } from '../lib/ctx';
import { Link } from 'react-router-dom';

export function SetupSnippets({ initial = 'express', title = 'Connect an application' }: { initial?: 'express' | 'fastify' | 'zero'; title?: string } = {}) {
  const { data } = useApi<any>('/api/settings');
  const [fw, setFw] = useState<'express' | 'fastify' | 'zero'>(initial);
  const key = data?.keys?.find((k: any) => !k.revoked)?.key || '<your-key>';
  const endpoint = data?.endpoint || 'http://localhost:4319';
  const env = `OBZERVER_KEY=${key}\nOBZERVER_ENDPOINT=${endpoint}\nOBZERVER_SERVICE=my-api`;
  const snippets = {
    zero: `# no code changes: preload the SDK
npm i @obzerver/node

${env.split('\n').join(' \\\n')} \\
  node --import @obzerver/node/register server.ts

# compiled or CommonJS apps
node -r @obzerver/node/register dist/server.js`,
    express: `// instrument.ts: loaded first with  node --import ./instrument.ts server.ts
import { init } from '@obzerver/node';
import type { Request } from 'express';

init({
  serviceId: 'shop-api',                 // or OBZERVER_SERVICE
  // release version is inferred from CI or .git; set serviceVersion to override
  http: { getUserId: (req: Request & { user?: { id: string } }) => req.user?.id },
});

// server.ts: your app, unchanged
import express from 'express';
const app = express();
app.get('/orders/:id', async (req, res) => {
  res.json(await orders.findById(req.params.id)); // pg/mysql2/redis queries are traced
});
app.listen(3000);`,
    fastify: `// instrument.ts: loaded first with  node --import ./instrument.ts server.ts
import { init } from '@obzerver/node';
init({ serviceId: 'billing' });

// server.ts
import Fastify from 'fastify';
import { pino } from '@obzerver/node';

const app = Fastify({ logger: { ...pino() } }); // optional: forward Fastify's logs
// Instances are picked up automatically via diagnostics_channel.
app.get('/invoices/:id', async (req) => invoices.find(req.params.id));
await app.listen({ port: 3001 });`,
  };
  return (
    <Card title={title} right={<Seg value={fw} onChange={setFw} options={[{ id: 'express', label: 'Express' }, { id: 'fastify', label: 'Fastify' }, { id: 'zero', label: 'Zero-code' }]} />}>
      <div className="flex flex-col gap-3">
        <div>
          <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">1. Environment</span><CopyButton text={env} className="btn h-6 text-[11px]" /></div>
          <div className="code">{env}</div>
        </div>
        <div>
          <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">2. {fw === 'zero' ? 'Run' : 'Initialise the SDK first'}</span><CopyButton text={snippets[fw]} className="btn h-6 text-[11px]" /></div>
          <div className="code">{snippets[fw]}</div>
        </div>
        <div className="text-mute text-[12px] leading-relaxed">
          Traced automatically: every HTTP request (route templates, middleware &amp; handler timings), thrown and <span className="mono">next(err)</span> errors with source lines, console/pino logs, <span className="mono">pg</span>, <span className="mono">mysql2</span>, <span className="mono">ioredis</span>, BullMQ workers, <span className="mono">node-cron</span> and <span className="mono">cron</span> jobs, outbound <span className="mono">http</span>/<span className="mono">fetch</span> with <span className="mono">traceparent</span> propagation, CPU/memory/event-loop/GC, and every method of classes in <span className="mono">*.service.ts</span> / <span className="mono">*.repository.ts</span> files. Add other classes with <span className="mono">instrument(MyClass)</span>, any other background function with <span className="mono">job('name', fn)</span>, and business numbers with <span className="mono">metrics.counter()</span>.
        </div>
      </div>
    </Card>
  );
}

export default function SettingsPage() {
  const link = useLinkQS();
  const projects = useApi<Array<{ slug: string; name: string }>>('/api/projects');
  const project = projects.data?.find((p) => p.slug === currentProject());
  const { data, error, reload } = useApi<any>('/api/settings');
  const [newKey, setNewKey] = useState('');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<SettingsIcon size={18} className="text-brand" />} title="Setup & settings" sub={`Collector at ${data.endpoint} · data kept for ${data.retentionDays} days${data.passwordProtected ? ' · dashboard password protected' : ''}`}
        right={<Link to={link('/projects')} className="text-[12px] text-ink2 hover:text-ink">Keys and setup for project <b className="text-ink">{project?.name ?? '…'}</b></Link>} />
      <SetupSnippets />
      <Card title={<span className="inline-flex items-center gap-2"><KeyRound size={14} />Ingest keys</span>} sub="one per app or environment; revoke to cut off a leaked key" pad={false}
        right={<form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); await api('/api/keys', { method: 'POST', json: { name: newKey || 'key' } }); setNewKey(''); reload(); }}>
          <input className="input h-7 w-40" placeholder="Key name" value={newKey} onChange={(e) => setNewKey(e.target.value)} /><button className="btn h-7"><Plus size={13} />Create</button>
        </form>}>
        <div className="pt-2">
          <DataTable rows={data.keys} cols={[
            { key: 'n', label: 'Name', render: (k: any) => <span className={k.revoked ? 'line-through text-mute' : ''}>{k.name}</span> },
            { key: 'k', label: 'Key', render: (k: any) => <span className="mono text-[11.5px]">{k.revoked ? `${k.key.slice(0, 12)}…` : k.key}</span> },
            { key: 'u', label: 'Last used', render: (k: any) => <span className="text-mute">{k.last_used ? ago(k.last_used) : 'never'}</span> },
            { key: 'a', label: '', render: (k: any) => k.revoked ? <span className="text-mute">revoked</span> : (
              <div className="flex justify-end gap-1"><CopyButton text={k.key} className="btn btn-ghost h-7" label="" /><button className="btn btn-ghost h-7 px-2" title="Revoke" onClick={async () => { if (window.confirm(`Revoke "${k.name}"? Apps using it stop reporting.`)) { await api(`/api/keys/${k.id}`, { method: 'DELETE' }); reload(); } }}><Trash2 size={13} /></button></div>
            ) },
          ]} />
        </div>
      </Card>
      {data.history && (
        <Card title={<span className="inline-flex items-center gap-2"><History size={14} />Long-term history</span>} sub="hourly roll-ups that outlive raw data; baselines and the assistant learn from them">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-[12.5px]">
            <div><div className="text-mute">Kept for</div><div className="font-medium">{data.history.days} days</div><div className="text-mute text-[11.5px]">hourly for {data.history.hourlyDays} days, then daily</div></div>
            <div><div className="text-mute">Raw data</div><div className="font-medium">{data.retentionDays} days</div><div className="text-mute text-[11.5px]">traces, spans, logs</div></div>
            <div><div className="text-mute">Oldest</div><div className="font-medium">{data.history.oldest ? time(data.history.oldest, true) : 'nothing yet'}</div><div className="text-mute text-[11.5px]">{data.history.rolledUntil ? `rolled up to ${ago(data.history.rolledUntil)}` : 'first roll-up within minutes'}</div></div>
            <div><div className="text-mute">Size</div><div className="font-medium">{data.history.bytes != null ? bytes(data.history.bytes) : '—'}</div><div className="text-mute text-[11.5px]">{data.history.rows.toLocaleString()} rows · <span className="mono">OBZERVER_HISTORY_DAYS</span></div></div>
          </div>
        </Card>
      )}
      <IntegrationsSummary />
    </div>
  );
}
