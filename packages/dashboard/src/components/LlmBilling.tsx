// 0.24.1: real LLM costs. Settings: connect Anthropic's and OpenAI's billing with an admin key (read-only, kept on the
// server). The Spend tab: what the providers billed against what Obzerver estimated, and why they differ.
import { useState } from 'react';
import { Receipt, RefreshCw, Trash2, AlertTriangle } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { Card, ErrorBox, Spinner, DataTable, Field, Ago, HoverTip } from './ui';
import { Input } from './form';
import { usd } from './LlmDetail';
import { PlusTag } from './PlusTag';

type Provider = 'anthropic' | 'openai';
interface Source { connected: boolean; demo?: boolean; key: string | null; scope: string[]; from: 'env' | 'settings' | null; env: string; lastSync: number | null; refreshedAt: number | null; error: string | null; days: number }
const NAME: Record<Provider, string> = { anthropic: 'Anthropic', openai: 'OpenAI' };
const HELP: Record<Provider, { key: string; scope: string; where: string }> = {
  anthropic: { key: 'sk-ant-admin01-…', scope: 'Workspace ids (optional)', where: 'Claude Console → Settings → Admin keys' },
  openai: { key: 'sk-admin-…', scope: 'Project ids (optional)', where: 'OpenAI Platform → Settings → Organization → Admin keys' },
};

function SourceRow({ p, s, onChange }: { p: Provider; s: Source; onChange: (n: Record<Provider, Source>) => void }) {
  const [key, setKey] = useState('');
  const [scope, setScope] = useState(s.scope.join(', '));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<Record<Provider, Source>>) => {
    setBusy(true); setErr(null);
    try { onChange(await fn()); setKey(''); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const scopeList = scope.split(/[\s,]+/).filter(Boolean);
  return (
    <div className="rounded-lg border border-line px-3 py-3 flex flex-col gap-2.5">
      <div className="flex items-center gap-2 text-[13px]">
        <span className="font-medium">{NAME[p]}</span>
        {s.connected ? <span className="pill !text-[11px]" style={{ color: s.error ? '#ff8a8a' : '#5fd38a' }}>{s.error ? 'sync failed' : 'connected'}</span> : <span className="pill !text-[11px] text-mute">not connected</span>}
        {s.demo ? <span className="pill !text-[11px] text-mute">demo data</span> : s.key && <span className="mono text-[11.5px] text-mute">{s.key}</span>}
        {s.from === 'env' && <span className="text-[11.5px] text-mute">from {s.env}</span>}
        {s.lastSync && <span className="ml-auto text-[11.5px] text-mute">synced <Ago ts={s.lastSync} />{s.refreshedAt ? <> · billed through {new Date(s.refreshedAt - 86400e3).toISOString().slice(0, 10)}</> : null}</span>}
      </div>
      {s.error && <div className="text-[12px] flex items-center gap-1.5" style={{ color: '#ff8a8a' }}><AlertTriangle size={13} />{s.error}</div>}
      {s.from !== 'env' && (
        <div className="grid grid-cols-1 @3xl:grid-cols-[2fr_1.4fr_auto] gap-2 items-end">
          <Field label={s.connected ? 'Replace the admin key' : 'Admin key'} hint={HELP[p].where}>
            <Input className="input mono h-8 w-full" type="password" autoComplete="off" placeholder={HELP[p].key} value={key} onChange={(e) => setKey(e.target.value)} />
          </Field>
          <Field label={HELP[p].scope} hint="Only these: when the key's organization also pays for apps outside this project">
            <Input className="input mono h-8 w-full" placeholder="All" value={scope} onChange={(e) => setScope(e.target.value)} />
          </Field>
          <div className="flex gap-2">
            <button className="btn btn-primary h-8" disabled={busy || (!key.trim() && !s.connected)}
              onClick={() => run(() => api(`/api/llm/billing/${p}`, { method: 'PUT', json: { ...(key.trim() ? { key: key.trim() } : {}), scope: scopeList } }))}>
              {busy ? 'Checking…' : s.connected ? 'Save' : 'Connect'}
            </button>
            {s.connected && <button className="btn h-8 !px-2" title="Disconnect (forgets the bills)" disabled={busy} onClick={() => run(() => api(`/api/llm/billing/${p}`, { method: 'DELETE' }))}><Trash2 size={13} /></button>}
          </div>
        </div>
      )}
      {err && <div className="text-[12px]" style={{ color: '#ff8a8a' }}>{err}</div>}
    </div>
  );
}

/** Settings → LLM calls → LLM billing. */
export function LlmBillingCard() {
  const s = useApi<Record<Provider, Source>>('/api/llm/billing');
  const [syncing, setSyncing] = useState(false);
  if (s.error) return <Card title="LLM billing"><ErrorBox error={s.error} /></Card>;
  if (!s.data) return <Card title="LLM billing"><Spinner /></Card>;
  const any = Object.values(s.data).some((x) => x.connected);
  return (
    <Card title={<span id="llm-billing" className="inline-flex items-center gap-2 scroll-mt-20"><Receipt size={14} />LLM billing<PlusTag /></span>}
      sub="What the providers actually billed, read with an admin key (read-only, kept on this server), every 6 hours. Budgets and spend then use the bill instead of list prices."
      right={any ? <button className="btn h-7" disabled={syncing} onClick={async () => { setSyncing(true); try { await api('/api/llm/billing/sync', { method: 'POST' }); await s.reload(); } finally { setSyncing(false); } }}>
        <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} />Sync now</button> : undefined}>
      <div className="flex flex-col gap-2">
        {(['anthropic', 'openai'] as Provider[]).map((p) => <SourceRow key={p} p={p} s={s.data![p]} onChange={() => s.reload()} />)}
        <div className="text-[11.5px] text-mute">Google bills through Cloud Billing: its costs stay estimated.</div>
      </div>
    </Card>
  );
}

interface Reconcile {
  providers: Array<{ provider: Provider; connected: boolean; through: string | null; error: string | null }>;
  totals: { billed: number; estimated: number; gap: number; gapPct: number | null };
  rows: Array<{ provider: Provider; model: string; billed: number; estimated: number; calls: number; gap: number; note: 'not_seen' | 'not_billed' | null }>;
  other: Array<{ provider: Provider; kind: string; amount: number }>;
  tiers: Array<{ provider: Provider; tier: string; amount: number }>;
}

const KIND: Record<string, string> = { web_search: 'Web search', code_execution: 'Code execution', session_usage: 'Agent sessions' };

/** The Spend tab: billed against estimated in the window, and what explains the gap. Only shown once billing is connected. */
export function ReconcileCard() {
  const win = useWin();
  const r = useApi<Reconcile>(`/api/llm/reconcile${win.q()}`, [win.tick]);
  if (r.error) return <ErrorBox error={r.error} />;
  if (!r.data) return null;
  const d = r.data;
  if (!d.providers.some((p) => p.connected)) return null;
  const through = d.providers.filter((p) => p.through).map((p) => `${p.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'} through ${p.through}`).join(', ');
  const notSeen = d.rows.filter((x) => x.note === 'not_seen');
  const pct = d.totals.gapPct;
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Receipt size={14} className="text-[#2bb3c0]" />Billed vs estimated<PlusTag /></span>}
      sub={through ? `the providers' bills in this window (${through}); later days stay estimated` : 'no billed days in this window yet'}>
      <div className="px-4 pb-3 flex flex-wrap gap-x-8 gap-y-2 text-[12.5px]">
        <div><div className="text-mute text-[11px] uppercase tracking-wider">Billed</div><div className="num text-[16px]">{usd(d.totals.billed)}</div></div>
        <div><div className="text-mute text-[11px] uppercase tracking-wider">Estimated</div><div className="num text-[16px] text-ink2">{usd(d.totals.estimated)}</div></div>
        <div><div className="text-mute text-[11px] uppercase tracking-wider">Difference</div>
          <div className="num text-[16px]" style={{ color: Math.abs(pct ?? 0) < 5 ? '#5fd38a' : '#ffb38a' }}>{d.totals.gap >= 0 ? '+' : '−'}{usd(Math.abs(d.totals.gap))}{pct != null ? <span className="text-[12px]"> ({pct >= 0 ? '+' : ''}{Math.round(pct)}%)</span> : null}</div></div>
        <div className="flex-1 min-w-[260px] text-ink2 self-center flex flex-col gap-1">
          {d.other.map((o) => <div key={o.provider + o.kind}>· {usd(o.amount)} of <b className="text-ink">{KIND[o.kind] ?? o.kind}</b> ({o.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'}): not tokens, so not in estimates.</div>)}
          {notSeen.length > 0 && <div>· {usd(notSeen.reduce((a, x) => a + x.billed, 0))} for {notSeen.map((x) => <span key={x.model} className="mono">{x.model} </span>)}which no app here reported: another app on the same key? Narrow it to workspaces or projects in Settings → LLM calls → LLM billing.</div>}
          {d.tiers.filter((t) => t.tier !== 'standard').map((t) => <div key={t.provider + t.tier}>· {usd(t.amount)} on the <b className="text-ink">{t.tier}</b> tier ({t.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'}), priced differently from list.</div>)}
        </div>
      </div>
      {d.rows.length > 0 && (
        <DataTable rows={d.rows} rowKey={(x) => x.provider + x.model} initialSort="gap" noun="models"
          cols={[
            { key: 'model', label: 'Model', sort: (x) => x.model, render: (x) => <span className="inline-flex items-center gap-2"><span className="mono text-[12px]">{x.model}</span>
              {x.note === 'not_seen' && <HoverTip tip="Billed, but no app here reported a call to it" underline="hover"><span className="pill !text-[10px]" style={{ color: '#ffb38a' }}>not seen</span></HoverTip>}
              {x.note === 'not_billed' && <HoverTip tip="Called, but not on the bill (yet): another organization's key, or a free tier" underline="hover"><span className="pill !text-[10px] text-mute">not billed</span></HoverTip>}</span> },
            { key: 'calls', label: 'Calls', num: true, sort: (x) => x.calls, render: (x) => x.calls ? x.calls.toLocaleString() : <span className="text-mute">—</span> },
            { key: 'est', label: 'Estimated', num: true, sort: (x) => x.estimated, render: (x) => usd(x.estimated) },
            { key: 'billed', label: 'Billed', num: true, sort: (x) => x.billed, render: (x) => usd(x.billed) },
            { key: 'gap', label: 'Difference', num: true, sort: (x) => Math.abs(x.gap), render: (x) => {
              const p = x.estimated ? (x.gap / x.estimated) * 100 : null;
              return <span style={{ color: Math.abs(p ?? 100) < 5 ? undefined : '#ffb38a' }}>{x.gap >= 0 ? '+' : '−'}{usd(Math.abs(x.gap))}{p != null ? <span className="text-mute text-[11px]"> ({p >= 0 ? '+' : ''}{Math.round(p)}%)</span> : null}</span>;
            } },
          ]} />
      )}
    </Card>
  );
}
