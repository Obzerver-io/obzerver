// 0.23.1: LLM calls. Two tabs, like Requests and SQL Server: Calls (what was spent and when, and every call, each
// opening on its request with the call open) and Models (each model's calls, failures, tokens, cost, latency and price).
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Sparkles, List, Boxes, X, Users as UsersIcon, Wallet } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, Stat, Seg, StateTag, Ago, HoverTip } from '../components/ui';
import { TimeChart, ChartCard, SERIES, type SeriesDef } from '../components/charts';
import { usd } from '../components/LlmDetail';
import { ReconcileCard as Reconcile } from '../components/LlmBilling';
import { PlusTag } from '../components/PlusTag';
import { hasPlus, plusOnly } from '../lib/plus';
const ReconcileCard = plusOnly('llm-costs', Reconcile);

interface Total { calls: number; failed: number; rateLimited: number; cost: number | null; unpriced: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }
interface Overview { total: Total; previous: Total; billed?: boolean; ttftP50Ms: number | null; bucketMs: number; models: string[]; points: Array<Record<string, number>> }
interface UsageRow extends Total { key: string; provider: string | null; p50Ms: number | null; p95Ms: number | null; ttftP50Ms: number | null; pricedAs?: string | null; services?: number }
interface Call {
  ts: number; service: string; env: string | null; operation: string | null; provider: string; model: string | null; api: string; stream: number; inputTokens: number | null; outputTokens: number | null;
  cacheReadTokens: number | null; cost: number | null; userId: string | null; tenantId: string | null; durationMs: number; ttftMs: number | null; finishReason: string | null; toolCalls: number; status: number | null; error: string | null; spanId: string | null; executionId: number | null;
}

type Tab = 'calls' | 'models' | 'spend';
const TABS: Tab[] = ['calls', 'models', 'spend'];
/** What the Calls list can be narrowed to, from the URL (a model, or who spent, from the other tabs). */
const FILTERS = [['model', 'model'], ['tenant', 'tenant'], ['user', 'user'], ['operation', 'route or job']] as const;
type Filter = typeof FILTERS[number][0];
type Sort = 'recent' | 'slow' | 'cost' | 'failed';
const PROVIDER: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', 'azure-openai': 'Azure OpenAI', bedrock: 'Bedrock', groq: 'Groq', mistral: 'Mistral', openrouter: 'OpenRouter', ollama: 'Ollama' };
const provider = (p: string | null) => (p ? PROVIDER[p] ?? p : '—');
const tokens = (v: number | null | undefined) => (v == null ? '—' : v >= 1e6 ? `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : v.toLocaleString());

/** The change from the window before, for a Stat. */
function delta(cur: number | null | undefined, prev: number | null | undefined): { deltaText?: string; deltaDir?: 'up' | 'down' | 'flat' } {
  if (cur == null || !prev) return {};
  const d = (cur - prev) / prev;
  if (Math.abs(d) < 0.02) return { deltaText: '0%', deltaDir: 'flat' };
  return { deltaText: `${Math.abs(d) >= 10 ? '>999' : Math.round(Math.abs(d) * 100)}%`, deltaDir: d > 0 ? 'up' : 'down' };
}

export default function LlmCalls() {
  const win = useWin();
  const params = useParams();
  const nav = useNavigate();
  const link = useLinkQS();
  const [sp, setSp] = useSearchParams();
  const tab: Tab = TABS.includes(params.tab as Tab) ? params.tab as Tab : 'calls';
  const filter = FILTERS.map(([k]) => k).find((k) => sp.get(k)) ?? null;
  const filterValue = filter ? sp.get(filter) : null;
  const go = (t: Tab, f?: { k: Filter; v: string } | null) => {
    const href = link(`/llm/${t}`);
    if (!f) return nav(href);
    const [path, qs] = href.split('?');
    const n = new URLSearchParams(qs ?? '');
    for (const [k] of FILTERS) n.delete(k);
    n.set(f.k, f.v);
    nav(`${path}?${n}`);
  };
  const ov = useApi<Overview>(`/api/llm/overview${win.q()}`, [win.tick]);
  const models = useApi<{ total: Total; rows: UsageRow[] }>(`/api/llm/usage${win.q({ by: 'model' })}`, [win.tick]);
  const t = ov.data?.total;
  const p = ov.data?.previous;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Sparkles size={18} className="text-brand" />} title="LLM calls"
        sub="Every call to OpenAI, Anthropic, Google and OpenAI-compatible models (and OpenTelemetry gen_ai spans): what it cost, how long it took, and the request that made it." />
      <div className="flex flex-wrap gap-2 -mt-3" role="tablist" aria-label="LLM calls">
        {([['calls', 'Calls', List, t?.calls || null], ['models', 'Models', Boxes, models.data?.rows.length || null], ['spend', 'Spend', Wallet, null]] as const).map(([k, label, Icon, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => tab !== k && go(k)}
            className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${tab === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
            <Icon size={14} className={tab === k ? 'text-brand' : 'text-mute'} />{label}
            {n != null && <span className={`text-[11px] font-medium px-1.5 rounded-full tabular-nums ${tab === k ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute group-hover:bg-[#2a2a37] group-hover:text-ink2'}`}>{num(n)}</span>}
          </button>
        ))}
      </div>
      {ov.error ? <ErrorBox error={ov.error} /> : !ov.data ? <Spinner /> : !t!.calls ? (
        <Card><Empty title="No LLM calls in this window" icon={<Sparkles size={20} />}>
          Node.js: <span className="mono">npm i @obzerver/plugin-llm</span> next to <span className="mono">@obzerver/node</span>, and calls made with openai, @anthropic-ai/sdk, @google/genai and the Vercel AI SDK are recorded on their own. Other languages: send OpenTelemetry spans with gen_ai attributes.
        </Empty></Card>
      ) : (
        <div className="grid grid-cols-2 @3xl:grid-cols-5 gap-3">
          <Stat label={ov.data.billed ? "Cost (as billed)" : "Cost"} value={usd(t!.cost)} {...delta(t!.cost, p!.cost)} sub={t!.unpriced ? `${num(t!.unpriced)} calls with no price` : p!.cost ? `${usd(p!.cost)} the window before` : `${tokens(t!.inputTokens + t!.outputTokens)} tokens`} onClick={() => go('models')} />
          <Stat label="Calls" value={num(t!.calls)} {...delta(t!.calls, p!.calls)} badWhen="none" sub={`${tokens(t!.inputTokens)} tokens in · ${tokens(t!.outputTokens)} out`} onClick={() => go('calls')} />
          <Stat label="Failed" value={num(t!.failed)} color={t!.failed ? '#ff8a8a' : undefined} sub={t!.failed ? `${pct(100 * t!.failed / t!.calls, 1)} of calls` : 'none'}
            onClick={() => { nav(link('/llm/calls')); setSp((x) => { const n = new URLSearchParams(x); n.set('sort', 'failed'); return n; }, { replace: true }); }} />
          <Stat label="Rate-limited (429)" value={num(t!.rateLimited)} color={t!.rateLimited ? '#ffb38a' : undefined} sub={t!.rateLimited ? 'the provider turned calls away' : 'none'} />
          <Stat label="First token (p50)" value={ov.data.ttftP50Ms != null ? ms(ov.data.ttftP50Ms) : '—'} sub="streamed calls" />
        </div>
      )}
      {tab === 'calls' && ov.data && t!.calls > 0 && <CostChart ov={ov.data} />}
      {tab === 'calls' && <CallsCard filter={filter} value={filterValue} clear={() => go('calls')} />}
      {tab === 'models' && <ModelsCard rows={models} onModel={(m) => go('calls', { k: 'model', v: m })} />}
      {tab === 'spend' && <SpendCard onWho={(k, v) => go('calls', { k, v })} />}
    </div>
  );
}

function CostChart({ ov }: { ov: Overview }) {
  const series: SeriesDef[] = [...ov.models, ...(ov.points.some((x) => x['m:other']) ? ['other'] : [])].map((m, i) => ({
    key: `m:${m}`, label: m === 'other' ? 'Other models' : m, color: m === 'other' ? '#5b6072' : SERIES[i], type: 'bar', stack: 'cost',
  }));
  const calls: SeriesDef[] = [{ key: 'calls', label: 'Calls', color: SERIES[0] }, { key: 'failed', label: 'Failed', color: '#d03b3b' }];
  return (
    <div className="grid @3xl:grid-cols-2 gap-3">
      <ChartCard title="Cost" sub="by model" series={series}><TimeChart data={ov.points} series={series} fmt={(v) => usd(v)} yFmt={(v) => usd(v)} /></ChartCard>
      <ChartCard title="Calls" sub="and failures" series={calls}><TimeChart data={ov.points} series={calls} fmt={(v) => num(v)} /></ChartCard>
    </div>
  );
}

function CallsCard({ filter, value, clear }: { filter: Filter | null; value: string | null; clear: () => void }) {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const [sp, setSp] = useSearchParams();
  const sort = (['recent', 'slow', 'cost', 'failed'] as Sort[]).includes(sp.get('sort') as Sort) ? sp.get('sort') as Sort : 'recent';
  const setSort = (v: Sort) => { const n = new URLSearchParams(sp); if (v === 'recent') n.delete('sort'); else n.set('sort', v); setSp(n, { replace: true }); };
  const calls = useApi<Call[]>(`/api/llm/calls${win.q({ sort, ...(filter && value ? { [filter]: value } : {}) })}`, [win.tick, sort, filter, value]);
  const label = FILTERS.find(([k]) => k === filter)?.[1];
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2">Calls{filter && value && <button className="pill !text-[11px] inline-flex items-center gap-1 hover:text-ink" onClick={clear} title="Show every call"><span className="text-mute">{label}</span><span className={filter === 'operation' ? '' : 'mono'}>{value}</span><X size={11} /></button>}</span>}
      sub="the 200 newest (or slowest, most expensive, failed); open one to see its conversation in its request"
      right={<Seg value={sort} onChange={setSort} options={[{ id: 'recent', label: 'Newest' }, { id: 'slow', label: 'Slowest' }, { id: 'cost', label: 'Most expensive' }, { id: 'failed', label: 'Failed' }]} />}>
      {calls.error ? <ErrorBox error={calls.error} /> : !calls.data ? <Spinner /> : (
        <DataTable rows={calls.data} rowKey={(r, i) => `${r.ts}-${r.spanId ?? i}`} paged={calls.data.length > 20} noun="calls" resetKey={`${sort}-${filter}-${value}`}
          onRow={(r) => r.executionId && nav(link(`/executions/${r.executionId}${r.spanId ? `?span=${r.spanId}` : ''}`))}
          empty={<Empty title={sort === 'failed' ? 'No failed calls' : 'No calls'}>{sort === 'failed' ? 'Every LLM call in this window succeeded.' : 'Nothing in this window.'}</Empty>}
          cols={[
            { key: 'ts', label: 'When', sort: (r) => r.ts, render: (r) => <Ago ts={r.ts} className="text-ink2 whitespace-nowrap" /> },
            { key: 'model', label: 'Model', sort: (r) => r.model ?? '', render: (r) => (
              <div className="flex items-center gap-2 min-w-0">
                <span className="mono text-[12px] truncate">{r.model ?? '—'}</span>
                {r.api === 'embeddings' && <span className="pill !text-[10px]">embeddings</span>}
                {r.toolCalls > 0 && <span className="pill !text-[10px]" style={{ color: '#ffc85a' }}>{r.toolCalls === 1 ? 'tool call' : `${r.toolCalls} tool calls`}</span>}
                {r.error && <HoverTip tip={r.error} underline="hover"><StateTag kind={r.status === 429 ? 'serious' : 'crit'}>{r.status === 429 ? '429' : 'failed'}</StateTag></HoverTip>}
              </div>
            ) },
            { key: 'op', label: 'Made by', sort: (r) => r.operation ?? '', render: (r) => <div className="min-w-0 max-w-[320px]"><div className="truncate text-ink2">{r.operation ?? <span className="text-mute">outside a request</span>}</div><div className="text-mute text-[11px] truncate">{[r.service, r.tenantId && `tenant ${r.tenantId}`, r.userId && `user ${r.userId}`].filter(Boolean).join(' · ')}</div></div> },
            { key: 'in', label: 'Tokens in', num: true, sort: (r) => r.inputTokens ?? 0, render: (r) => <span title={r.cacheReadTokens ? `${num(r.cacheReadTokens)} from the cache` : undefined}>{tokens(r.inputTokens)}{r.cacheReadTokens ? <span className="text-mute text-[11px]"> ({tokens(r.cacheReadTokens)} cached)</span> : null}</span> },
            { key: 'out', label: 'Out', num: true, sort: (r) => r.outputTokens ?? 0, render: (r) => tokens(r.outputTokens) },
            { key: 'cost', label: 'Cost', num: true, sort: (r) => r.cost ?? -1, render: (r) => r.cost == null ? <span className="text-mute" title="No price for this model: add one in Settings">—</span> : usd(r.cost) },
            { key: 'ttft', label: 'First token', num: true, sort: (r) => r.ttftMs ?? -1, render: (r) => r.ttftMs != null ? ms(r.ttftMs) : <span className="text-mute">—</span> },
            { key: 'dur', label: 'Latency', num: true, sort: (r) => r.durationMs, render: (r) => ms(r.durationMs) },
          ]} />
      )}
    </Card>
  );
}

function ModelsCard({ rows, onModel }: { rows: ReturnType<typeof useApi<{ total: Total; rows: UsageRow[] }>>; onModel: (m: string) => void }) {
  const link = useLinkQS();
  const nav = useNavigate();
  const d = rows.data;
  const max = Math.max(0, ...(d?.rows ?? []).map((r) => r.cost ?? 0));
  return (
    <Card pad={false} title="Models" sub="each model's calls, failures, tokens, cost and speed; open one for its calls"
      right={<button className="btn" onClick={() => nav(link('/settings?tab=llm') + '#llm-prices')}>Prices…</button>}>
      {rows.error ? <ErrorBox error={rows.error} /> : !d ? <Spinner /> : (
        <DataTable rows={d.rows} rowKey={(r) => r.key} initialSort="cost" onRow={(r) => onModel(r.key)} noun="models" paged={d.rows.length > 20}
          empty={<Empty title="No LLM calls in this window" />}
          cols={[
            { key: 'model', label: 'Model', sort: (r) => r.key, render: (r) => (
              <div className="min-w-0"><div className="mono text-[12px] truncate">{r.key}</div><div className="text-mute text-[11px]">{provider(r.provider)}{r.services && r.services > 1 ? ` · ${r.services} applications` : ''}</div></div>
            ) },
            { key: 'calls', label: 'Calls', num: true, sort: (r) => r.calls, render: (r) => num(r.calls) },
            { key: 'failed', label: 'Failed', num: true, sort: (r) => r.failed, render: (r) => r.failed ? <span style={{ color: '#ff8a8a' }}>{num(r.failed)} <span className="text-[11px]">({pct(100 * r.failed / r.calls, 1)})</span>{r.rateLimited ? <span className="text-[11px]" style={{ color: '#ffb38a' }}> · {num(r.rateLimited)}×429</span> : null}</span> : <span className="text-mute">0</span> },
            { key: 'in', label: 'Tokens in', num: true, sort: (r) => r.inputTokens, render: (r) => <span>{tokens(r.inputTokens)}{r.cacheReadTokens ? <span className="text-mute text-[11px]"> ({pct(100 * r.cacheReadTokens / Math.max(1, r.inputTokens), 0)} cached)</span> : null}</span> },
            { key: 'out', label: 'Out', num: true, sort: (r) => r.outputTokens, render: (r) => tokens(r.outputTokens) },
            { key: 'per', label: 'Per call', num: true, sort: (r) => (r.cost ?? 0) / r.calls, render: (r) => r.cost == null ? <span className="text-mute">—</span> : usd(r.cost / Math.max(1, r.calls - r.unpriced)) },
            { key: 'p50', label: 'p50', num: true, sort: (r) => r.p50Ms ?? 0, render: (r) => ms(r.p50Ms) },
            { key: 'p95', label: 'p95', num: true, sort: (r) => r.p95Ms ?? 0, render: (r) => ms(r.p95Ms) },
            { key: 'ttft', label: 'First token', num: true, sort: (r) => r.ttftP50Ms ?? -1, render: (r) => r.ttftP50Ms != null ? ms(r.ttftP50Ms) : <span className="text-mute">—</span> },
            { key: 'cost', label: 'Cost', num: true, sort: (r) => r.cost ?? -1, render: (r) => r.cost == null
              ? <HoverTip tip="No price for this model. Add one in Settings → LLM calls → LLM prices." underline="hover"><span className="text-mute">no price</span></HoverTip>
              : <span className="inline-flex items-center gap-2 justify-end" title={r.pricedAs && r.pricedAs !== r.key ? `Priced as ${r.pricedAs}` : undefined}>
                  <span className="h-1.5 rounded-full bg-[#2bb3c0]" style={{ width: Math.max(2, Math.round(48 * (r.cost / (max || 1)))) }} />{usd(r.cost)}
                </span> },
          ]} />
      )}
    </Card>
  );
}

interface SpendRow { key: string; calls: number; cost: number | null; previous: number | null; share: number; topModel: string | null; failed: number }
interface Budget { month: string; cost: number; forecast: number | null; pct: number | null; budget: { monthly: number | null; perTenant: number | null; perUser: number | null }; overTenants: number; overUsers: number }
type Who = 'tenant' | 'user' | 'operation';
const NONE: Record<Who, string> = { tenant: '(no tenant)', user: '(no user)', operation: '(outside a request)' };

/** 0.23.2: who spends. Tenants, users, or the routes and jobs that made the calls, with the change from the window
 *  before; this month against the budgets on top. */
function SpendCard({ onWho }: { onWho: (k: Who, v: string) => void }) {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const [sp, setSp] = useSearchParams();
  const by = (['tenant', 'user', 'operation'] as Who[]).includes(sp.get('by') as Who) ? sp.get('by') as Who : 'tenant';
  const setBy = (v: Who) => { const n = new URLSearchParams(sp); if (v === 'tenant') n.delete('by'); else n.set('by', v); setSp(n, { replace: true }); };
  const d = useApi<{ total: number | null; attributed: number; billed?: boolean; rows: SpendRow[] }>(`/api/llm/spend${win.q({ by })}`, [win.tick, by]);
  const b = useApi<Budget>(hasPlus(win.meta, 'llm-costs') ? '/api/llm/budget' : null, [win.tick]);
  const noun = by === 'tenant' ? 'Tenant' : by === 'user' ? 'User' : 'Route or job';
  const unattributed = d.data && d.data.total ? 1 - d.data.attributed / d.data.total : 0;
  return (
    <>
      {b.data && (
        <div className="card px-4 py-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-[12.5px]">
          <span className="inline-flex items-center gap-2 font-medium"><Wallet size={14} className="text-[#2bb3c0]" />This month<PlusTag /></span>
          <span><span className="num text-[15px] text-ink">{usd(b.data.cost)}</span>{b.data.budget.monthly != null && <span className="text-mute"> of {usd(b.data.budget.monthly)} ({Math.floor(b.data.pct ?? 0)}%)</span>}</span>
          {b.data.forecast != null && <span className="text-ink2">On pace for {usd(b.data.forecast)}{b.data.budget.monthly != null && b.data.forecast > b.data.budget.monthly ? <span style={{ color: '#ffb38a' }}> · over budget</span> : ''}</span>}
          {b.data.budget.perTenant != null && <span className="text-ink2">{b.data.overTenants ? <span style={{ color: '#ff8a8a' }}>{b.data.overTenants} tenant{b.data.overTenants > 1 ? 's' : ''} over</span> : 'No tenant over'} {usd(b.data.budget.perTenant)}</span>}
          {b.data.budget.perUser != null && <span className="text-ink2">{b.data.overUsers ? <span style={{ color: '#ff8a8a' }}>{b.data.overUsers} user{b.data.overUsers > 1 ? 's' : ''} over</span> : 'No user over'} {usd(b.data.budget.perUser)}</span>}
          <button className="btn ml-auto" onClick={() => nav(link('/usage') + '#llm-budget')}>{b.data.budget.monthly == null && b.data.budget.perTenant == null && b.data.budget.perUser == null ? 'Set a budget…' : 'Budgets…'}</button>
        </div>
      )}
      <ReconcileCard />
      <Card pad={false} title="Who spends" sub={`${by === 'operation' ? 'the routes and jobs that made the calls, in this window' : `per ${by}, as your app sets it (setTenant, setUser), in this window`}${d.data?.billed ? ' · scaled to the bill where billed' : ''}`}
        right={<Seg value={by} onChange={setBy} options={[{ id: 'tenant', label: 'Tenants' }, { id: 'user', label: 'Users' }, { id: 'operation', label: 'Routes & jobs' }]} />}>
        {d.error ? <ErrorBox error={d.error} /> : !d.data ? <Spinner /> : (
          <>
            {by !== 'operation' && unattributed > 0.5 && (
              <div className="mx-4 mb-2 rounded-md border border-line px-3 py-2 text-[12px] text-ink2 flex items-center gap-2"><UsersIcon size={13} className="text-mute" />
                {pct(100 * unattributed, 0)} of the cost has no {by}. Calls are tied to one when they run in a request that called <span className="mono">obzerver.{by === 'tenant' ? 'setTenant' : 'setUser'}()</span>.</div>
            )}
            <DataTable rows={d.data.rows} rowKey={(r) => r.key} initialSort="cost" paged={d.data.rows.length > 20} noun={by === 'operation' ? 'routes and jobs' : `${by}s`} resetKey={by}
              onRow={(r) => r.key !== NONE[by] && onWho(by, r.key)}
              empty={<Empty title="No LLM calls in this window" />}
              cols={[
                { key: 'who', label: noun, sort: (r) => r.key, render: (r) => r.key === NONE[by] ? <span className="text-mute">{r.key}</span> : <span className={by === 'operation' ? '' : 'mono text-[12px]'}>{r.key}</span> },
                { key: 'calls', label: 'Calls', num: true, sort: (r) => r.calls, render: (r) => <span>{num(r.calls)}{r.failed ? <span className="text-[11px]" style={{ color: '#ff8a8a' }}> · {num(r.failed)} failed</span> : null}</span> },
                { key: 'model', label: 'Mostly', sort: (r) => r.topModel ?? '', render: (r) => <span className="mono text-[11.5px] text-ink2">{r.topModel ?? '—'}</span> },
                { key: 'share', label: 'Share', num: true, sort: (r) => r.share, render: (r) => <span className="inline-flex items-center gap-2 justify-end"><span className="h-1.5 rounded-full bg-[#2bb3c0]" style={{ width: Math.max(2, Math.round(60 * r.share)) }} />{pct(100 * r.share, 0)}</span> },
                { key: 'chg', label: 'vs before', num: true, sort: (r) => (r.cost ?? 0) - (r.previous ?? 0), render: (r) => {
                  if (!r.previous) return r.cost ? <span className="text-[11.5px]" style={{ color: '#ffb38a' }}>new</span> : <span className="text-mute">—</span>;
                  const ch = ((r.cost ?? 0) - r.previous) / r.previous;
                  return Math.abs(ch) < 0.05 ? <span className="text-mute">same</span> : <span style={{ color: ch > 0 ? '#ffb38a' : '#5fd38a' }}>{ch > 0 ? '+' : '−'}{Math.abs(ch) >= 10 ? '>999' : Math.round(Math.abs(ch) * 100)}%</span>;
                } },
                { key: 'cost', label: 'Cost', num: true, sort: (r) => r.cost ?? -1, render: (r) => usd(r.cost) },
              ]} />
          </>
        )}
      </Card>
    </>
  );
}
