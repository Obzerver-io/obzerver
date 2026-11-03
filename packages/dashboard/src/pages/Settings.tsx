import { useState } from 'react';
import { Settings as SettingsIcon, Plus, Trash2, RefreshCw, KeyRound, Bot } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { ago } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, CopyButton, Seg, DataTable } from '../components/ui';

export function SetupSnippets() {
  const { data } = useApi<any>('/api/settings');
  const [fw, setFw] = useState<'express' | 'fastify' | 'zero'>('express');
  const key = data?.keys?.find((k: any) => !k.revoked)?.key || '<your-key>';
  const endpoint = data?.endpoint || 'http://localhost:4319';
  const env = `TRACEBEAM_KEY=${key}\nTRACEBEAM_ENDPOINT=${endpoint}\nTRACEBEAM_SERVICE=my-api`;
  const snippets = {
    zero: `# no code changes: preload the SDK
npm i @tracebeam/node

${env.split('\n').join(' \\\n')} \\
  node --import @tracebeam/node/register server.ts

# compiled or CommonJS apps
node -r @tracebeam/node/register dist/server.js`,
    express: `// instrument.ts: loaded first with  node --import ./instrument.ts server.ts
import { init } from '@tracebeam/node';
import type { Request } from 'express';

init({
  serviceId: 'shop-api',                 // or TRACEBEAM_SERVICE
  serviceVersion: process.env.GIT_SHA,   // enables Releases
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
import { init } from '@tracebeam/node';
init({ serviceId: 'billing' });

// server.ts
import Fastify from 'fastify';
import { pino } from '@tracebeam/node';

const app = Fastify({ logger: { ...pino() } }); // optional: forward Fastify's logs
// Instances are picked up automatically via diagnostics_channel.
app.get('/invoices/:id', async (req) => invoices.find(req.params.id));
await app.listen({ port: 3001 });`,
  };
  return (
    <Card title="Connect an application" right={<Seg value={fw} onChange={setFw} options={[{ id: 'express', label: 'Express' }, { id: 'fastify', label: 'Fastify' }, { id: 'zero', label: 'Zero-code' }]} />}>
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
          Traced automatically: every HTTP request (route templates, middleware &amp; handler timings), thrown and <span className="mono">next(err)</span> errors with source lines, console/pino logs, <span className="mono">pg</span>, <span className="mono">mysql2</span>, <span className="mono">ioredis</span>, outbound <span className="mono">http</span>/<span className="mono">fetch</span> with <span className="mono">traceparent</span> propagation, and CPU/memory/event-loop/GC. Add class methods with <span className="mono">instrument(OrdersService)</span>, jobs with <span className="mono">bullmq(processor)</span> or <span className="mono">cron('name', fn)</span>, and business numbers with <span className="mono">metrics.counter()</span>.
        </div>
      </div>
    </Card>
  );
}

export default function SettingsPage() {
  const { data, error, reload } = useApi<any>('/api/settings');
  const [newKey, setNewKey] = useState('');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const mcpJson = JSON.stringify({ mcpServers: { tracebeam: { type: 'http', url: data.mcp.url, headers: { Authorization: `Bearer ${data.mcp.token}` } } } }, null, 2);
  const claudeCmd = `claude mcp add --transport http tracebeam ${data.mcp.url} --header "Authorization: Bearer ${data.mcp.token}"`;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<SettingsIcon size={18} className="text-brand" />} title="Setup & settings" sub={`Collector at ${data.endpoint} · data kept for ${data.retentionDays} days${data.passwordProtected ? ' · dashboard password protected' : ''}`} />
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
      <Card title={<span className="inline-flex items-center gap-2"><Bot size={14} />MCP server for coding agents</span>} sub="read-only: nothing can be changed over MCP"
        right={<button className="btn h-7" onClick={async () => { if (window.confirm('Rotate the MCP token? Existing agent configs stop working.')) { await api('/api/settings/mcp-token', { method: 'POST' }); reload(); } }}><RefreshCw size={13} />Rotate token</button>}>
        <div className="flex flex-col gap-3">
          <div className="text-ink2 text-[12.5px]">Let Claude Code, Cursor or any MCP client investigate regressions, follow a trace into its logs, or check whether an error is still happening, using the same data you see here.</div>
          <div>
            <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">Claude Code</span><CopyButton text={claudeCmd} className="btn h-6 text-[11px]" /></div>
            <div className="code">{claudeCmd}</div>
          </div>
          <div>
            <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">Cursor / generic mcp.json</span><CopyButton text={mcpJson} className="btn h-6 text-[11px]" /></div>
            <div className="code">{mcpJson}</div>
          </div>
          <div className="flex flex-wrap gap-1.5">{data.mcp.tools.map((t: string) => <span key={t} className="pill mono !text-[11px]">{t}</span>)}</div>
        </div>
      </Card>
    </div>
  );
}
