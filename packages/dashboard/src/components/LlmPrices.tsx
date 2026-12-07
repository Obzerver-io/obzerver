// 0.23.1: LLM prices in Settings. The built-in table (read-only, searchable), this project's own prices (added,
// changed, removed), and models called recently that have no price, each one click from a row to fill in.
import { useEffect, useMemo, useState } from 'react';
import { Sparkles, Trash2, Plus } from 'lucide-react';
import { useApi, api } from '../lib/api';
import { Card, Spinner, ErrorBox, DataTable } from './ui';
import { Input } from './form';

interface Price { input: number; output: number; cacheRead?: number; cacheWrite?: number; long?: { over: number; input: number; output: number } }
interface Prices { asOf: string; builtIn: Record<string, Price>; overrides: Record<string, Price>; unpriced: Array<{ model: string; calls: number }> }
interface Row { model: string; input: string; output: string; cacheRead: string; cacheWrite: string }

const fmt = (v: number | undefined) => (v == null ? '' : String(v));
const toRow = (model: string, p?: Price): Row => ({ model, input: fmt(p?.input), output: fmt(p?.output), cacheRead: fmt(p?.cacheRead), cacheWrite: fmt(p?.cacheWrite) });
const money = (v: number | undefined) => (v == null ? '—' : `$${v}`);

export function LlmPricesCard() {
  const prices = useApi<Prices>('/api/llm/prices');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { if (prices.data && !rows) setRows(Object.entries(prices.data.overrides).map(([m, p]) => toRow(m, p))); }, [prices.data, rows]);
  // The Models tab's "Prices…" button lands here.
  useEffect(() => { if (rows && window.location.hash === '#llm-prices') setTimeout(() => document.getElementById('llm-prices')?.scrollIntoView({ block: 'start' }), 50); }, [!!rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const builtIn = useMemo(() => Object.entries(prices.data?.builtIn ?? {}).filter(([k]) => !q || k.includes(q.toLowerCase())).map(([model, p]) => ({ model, ...p })), [prices.data, q]);
  if (prices.error) return <Card title="LLM prices"><ErrorBox error={prices.error} /></Card>;
  if (!prices.data || !rows) return <Card title="LLM prices"><Spinner /></Card>;
  const d = prices.data;
  const set = (i: number, k: keyof Row, v: string) => { setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r))); setMsg(null); };
  const add = (model = '', from?: Price) => { setRows([...rows, toRow(model, from)]); setMsg(null); };
  const bad = (r: Row) => !r.model.trim() || [r.input, r.output].some((v) => v.trim() === '' || !(Number(v) >= 0)) || [r.cacheRead, r.cacheWrite].some((v) => v.trim() !== '' && !(Number(v) >= 0));
  const dirty = JSON.stringify(rows.map((r) => toRow(r.model.trim().toLowerCase(), undefined).model).concat(rows.map((r) => `${r.input}|${r.output}|${r.cacheRead}|${r.cacheWrite}`)))
    !== JSON.stringify(Object.keys(d.overrides).concat(Object.values(d.overrides).map((p) => `${fmt(p.input)}|${fmt(p.output)}|${fmt(p.cacheRead)}|${fmt(p.cacheWrite)}`)));
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      const body = Object.fromEntries(rows.map((r) => [r.model.trim(), {
        input: Number(r.input), output: Number(r.output), ...(r.cacheRead.trim() ? { cacheRead: Number(r.cacheRead) } : {}), ...(r.cacheWrite.trim() ? { cacheWrite: Number(r.cacheWrite) } : {}),
      }]));
      const res = await api<{ overrides: Record<string, Price> }>('/api/llm/prices', { method: 'PUT', json: body });
      setRows(Object.entries(res.overrides).map(([m, p]) => toRow(m, p)));
      await prices.reload();
      setMsg({ ok: true, text: 'Saved. New calls are priced with these; calls already stored keep their cost.' });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  const missing = d.unpriced.filter((u) => !rows.some((r) => r.model.trim().toLowerCase() === u.model.toLowerCase()));
  return (
    <Card title={<span id="llm-prices" className="inline-flex items-center gap-2 scroll-mt-20"><Sparkles size={14} />LLM prices</span>}
      sub={`USD per million tokens · yours first, then list prices as of ${d.asOf}`}>
      <div className="flex flex-col gap-4 text-[12.5px]">
        {missing.length > 0 && (
          <div className="rounded-md border border-[#4a3a1a] bg-[#211a0d] px-3 py-2 flex flex-wrap items-center gap-2">
            <span className="text-[#ffc85a]">Called in the last 30 days with no price:</span>
            {missing.map((u) => <button key={u.model} className="pill mono !text-[11px] hover:text-ink inline-flex items-center gap-1" onClick={() => add(u.model)} title="Add a price for it"><Plus size={11} />{u.model}<span className="text-mute">×{u.calls.toLocaleString()}</span></button>)}
          </div>
        )}
        <div className="flex flex-col gap-2">
          <div className="font-medium">Your prices</div>
          <div className="text-mute text-[11.5px] -mt-1">For a negotiated rate, a fine-tuned or self-hosted model. A dated name (claude-sonnet-5-5-20261001) is priced as its model; another word after the name (gpt-5.5-mini) is another model.</div>
          {rows.length === 0 && <div className="text-mute">None: every call is priced from the built-in list.</div>}
          {rows.length > 0 && (
            <div className="grid gap-2 items-center" style={{ gridTemplateColumns: 'minmax(180px,2fr) repeat(4, minmax(80px,1fr)) 32px' }}>
              {['Model', 'Input', 'Output', 'Cache read', 'Cache write', ''].map((h) => <div key={h} className="text-mute text-[11px] uppercase tracking-wider">{h}</div>)}
              {rows.map((r, i) => (
                <div key={i} className="contents">
                  <Input value={r.model} onChange={(e) => set(i, 'model', e.target.value)} placeholder="my-finetune" className="input mono" aria-label="Model" />
                  {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map((k) => (
                    <Input key={k} value={r[k]} onChange={(e) => set(i, k, e.target.value)} inputMode="decimal" placeholder={k === 'input' || k === 'output' ? '$' : 'as input'} aria-label={k} className="input tabular-nums" />
                  ))}
                  <button className="btn h-8 w-8 !px-0 justify-center" onClick={() => { setRows(rows.filter((_, j) => j !== i)); setMsg(null); }} aria-label={`Remove ${r.model}`}><Trash2 size={13} /></button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-center gap-2">
            <button className="btn" onClick={() => add()}><Plus size={13} />Add a price</button>
            <button className="btn btn-primary" disabled={busy || !dirty || rows.some(bad)} onClick={save}>{busy ? 'Saving…' : 'Save prices'}</button>
            {rows.some(bad) && <span className="text-mute text-[11.5px]">Each price needs a model, an input and an output price.</span>}
            {msg && <span className="text-[11.5px]" style={{ color: msg.ok ? '#5fd38a' : '#ff8a8a' }}>{msg.text}</span>}
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-3"><span className="font-medium">Built-in prices</span><span className="text-mute">{Object.keys(d.builtIn).length} models</span>
            <div className="ml-auto w-[220px]"><Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a model" aria-label="Find a model" className="input h-7 w-full" /></div></div>
          <div className="border border-line rounded-md">
            <DataTable rows={builtIn} rowKey={(r) => r.model} initialSort="model" initialDir="asc" maxHeight={320} noun="models"
              cols={[
                { key: 'model', label: 'Model', sort: (r) => r.model, render: (r) => <span className="mono text-[12px]">{r.model}</span> },
                { key: 'in', label: 'Input', num: true, sort: (r) => r.input, render: (r) => money(r.input) },
                { key: 'out', label: 'Output', num: true, sort: (r) => r.output, render: (r) => money(r.output) },
                { key: 'cr', label: 'Cache read', num: true, sort: (r) => r.cacheRead ?? r.input, render: (r) => money(r.cacheRead) },
                { key: 'cw', label: 'Cache write', num: true, sort: (r) => r.cacheWrite ?? r.input, render: (r) => money(r.cacheWrite) },
                { key: 'long', label: 'Long context', sort: (r) => r.long?.over ?? 0, render: (r) => r.long ? <span className="text-ink2">over {Math.round(r.long.over / 1000)}k: ${r.long.input} / ${r.long.output}</span> : <span className="text-mute">—</span> },
                { key: 'x', label: '', render: (r) => <button className="text-[11.5px] link" onClick={(e) => { e.stopPropagation(); add(r.model, r); }}>Override</button> },
              ]} />
          </div>
        </div>
      </div>
    </Card>
  );
}

/** 0.23.2: what the server keeps of LLM conversations for this project. Tokens, cost and timing are kept either way. */
export function LlmContentCard() {
  const s = useApi<{ keep: 'all' | 'failed' | 'none' }>('/api/llm/content');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (s.error) return <Card title="LLM conversations"><ErrorBox error={s.error} /></Card>;
  if (!s.data) return <Card title="LLM conversations"><Spinner /></Card>;
  const choose = async (keep: 'all' | 'failed' | 'none') => {
    setBusy(true); setErr(null);
    try { await api('/api/llm/content', { method: 'PUT', json: { keep } }); await s.reload(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const opts = [
    ['all', 'Keep every conversation', 'Prompts, responses and tool calls, with secrets masked, for every sampled call.'],
    ['failed', 'Only failed calls', 'Enough to debug errors and refusals; successful calls keep tokens, cost and timing only.'],
    ['none', 'Don\'t keep conversations', 'For prompts with personal or customer data. Tokens, cost, timing and leak reports still work.'],
  ] as const;
  return (
    <Card title={<span id="llm-content" className="inline-flex items-center gap-2 scroll-mt-20"><Sparkles size={14} />LLM conversations</span>}
      sub="What this project keeps of what your apps send to LLMs and get back. Applies to calls from now on; to stop them leaving your app at all, set llm.captureContent: false in the SDK.">
      <div className="grid grid-cols-1 @3xl:grid-cols-3 gap-2" role="radiogroup" aria-label="LLM conversations">
        {opts.map(([k, title, sub]) => (
          <button key={k} role="radio" aria-checked={s.data!.keep === k} disabled={busy} onClick={() => s.data!.keep !== k && choose(k)}
            className={`text-left rounded-lg border px-3 py-2.5 transition-colors ${s.data!.keep === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)]' : 'border-line hover:bg-[#1b1b25] hover:border-line2'}`}>
            <div className="flex items-center gap-2 text-[12.8px] font-medium">
              <span className={`w-3 h-3 rounded-full border ${s.data!.keep === k ? 'border-brand bg-brand' : 'border-line2'}`} />{title}
            </div>
            <div className="text-mute text-[11.5px] mt-1 leading-snug">{sub}</div>
          </button>
        ))}
      </div>
      {err && <div className="text-[12px] mt-2" style={{ color: '#ff8a8a' }}>{err}</div>}
    </Card>
  );
}
