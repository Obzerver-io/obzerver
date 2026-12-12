// 0.25.4: Settings → Data and privacy → Redaction. The project's own rules, applied by the collector before anything is stored (to every
// app, SDK or OpenTelemetry, from the moment they are saved), and what was taken out in the last 30 days.
import { useEffect, useState } from 'react';
import { ShieldCheck, Plus, Trash2, ScrollText, Waypoints, Database, Sparkles, type LucideIcon } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useCan, RoleNote } from '../lib/auth';
import { Card, ErrorBox, Spinner } from './ui';
import { Input } from './form';
import { num } from '../lib/format';
import { PlusTag } from './PlusTag';
import { useWin } from '../lib/ctx';
import { plusTier } from '../lib/plus';

type Signal = 'logs' | 'traces' | 'sql' | 'llm';
type Rule = { pii: boolean; keys: string; patterns: Array<{ name: string; pattern: string }> };
const SIGNALS: Array<[Signal, string, string, LucideIcon]> = [
  ['logs', 'Logs and errors', 'messages, attributes, error messages and stacks', ScrollText],
  ['traces', 'Traces', 'request names, paths, query strings, headers, bodies, URLs, attributes', Waypoints],
  ['sql', 'Database', 'statements and their attributes (values are never kept)', Database],
  ['llm', 'LLM', 'prompts, responses, tool arguments and results', Sparkles],
];
const KIND: Record<string, string> = { email: 'Emails', phone: 'Phone numbers', card: 'Card numbers', iban: 'IBANs', ssn: 'SSNs', ip: 'IP addresses', secret: 'Secrets' };

export function RedactionCard() {
  const manage = useCan()('settings.manage');
  // 0.28.1: your own field names and patterns are Obzerver Plus; without it, saved ones show (and can be removed).
  const own = plusTier(useWin().meta);
  const { data, error, reload } = useApi<{ rules: { signals: Partial<Record<Signal, { pii?: boolean; keys?: string[]; patterns?: Array<{ name: string; pattern: string }> }>> }; summary: Array<{ signal: string; kind: string; sdk: number; collector: number }> }>('/api/redaction');
  const [rules, setRules] = useState<Record<Signal, Rule> | null>(null);
  const [tab, setTab] = useState<Signal>(() => { const h = typeof location !== 'undefined' ? location.hash.replace('#redaction-', '') : ''; return (['logs', 'traces', 'sql', 'llm'] as string[]).includes(h) ? (h as Signal) : 'logs'; });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!data) return;
    const r = {} as Record<Signal, Rule>;
    for (const [s] of SIGNALS) { const x = data.rules.signals[s]; r[s] = { pii: x?.pii !== false, keys: (x?.keys ?? []).join(', '), patterns: x?.patterns ?? [] }; }
    setRules(r);
  }, [data]);
  if (error) return <ErrorBox error={error} />;
  if (!data || !rules) return <Spinner />;
  const set = (s: Signal, patch: Partial<Rule>) => setRules({ ...rules, [s]: { ...rules[s], ...patch } });
  const save = async () => {
    setSaving(true); setMsg(null);
    try {
      await api('/api/redaction', { method: 'PUT', json: { signals: Object.fromEntries(SIGNALS.map(([s]) => [s, { pii: rules[s].pii, keys: rules[s].keys.split(',').map((k) => k.trim()).filter(Boolean), patterns: rules[s].patterns.filter((p) => p.name && p.pattern) }])) } });
      setMsg({ ok: true, text: 'Saved. Applied to everything that arrives from now on.' });
      reload();
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setSaving(false); }
  };
  return (
    <Card title={<span id="redaction" className="inline-flex items-center gap-2"><ShieldCheck size={14} className="text-good" />Redaction</span>}
      sub="taken out before anything is stored: secrets always; emails, phone numbers and IPs as pseudonyms ([EMAIL:7f3a9c21], searchable by the real value); cards, IBANs and SSNs as markers">
      <div className="flex flex-col gap-3 text-[12.5px]">
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Redaction">
          {SIGNALS.map(([k, label, , Icon]) => {
            const n = data.summary.filter((r) => r.signal === k).reduce((a, r) => a + r.sdk + r.collector, 0);
            const custom = !rules[k].pii || rules[k].keys.trim() !== '' || rules[k].patterns.length > 0;
            return (
              <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
                className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${tab === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
                <Icon size={14} className={tab === k ? 'text-brand' : 'text-mute'} />{label}
                {custom && <span className="w-1.5 h-1.5 rounded-full bg-brand" title="Has its own rules" />}
                {n > 0 && <span title="Taken out in the last 30 days" className={`text-[11px] font-medium px-1.5 rounded-full tabular-nums ${tab === k ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute group-hover:bg-[#2a2a37] group-hover:text-ink2'}`}>{num(n)}</span>}
              </button>
            );
          })}
        </div>
        {(() => { const [s, , what] = SIGNALS.find(([k]) => k === tab)!; return (
          <div role="tabpanel" className="border border-line rounded-md p-3 flex flex-col gap-2 w-full max-w-[680px]">
            <div className="flex flex-col gap-1.5">
              <div className="text-mute">Covers {what}.</div>
              <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink2 self-start">
                <input type="checkbox" checked={rules[s].pii} onChange={(e) => set(s, { pii: e.target.checked })} />Personal data out (from OpenTelemetry apps)
              </label>
            </div>
            {(own || rules[s].keys.trim() !== '') && <div className="flex items-center gap-2"><span className="text-mute w-[90px] shrink-0 inline-flex items-center gap-1">More fields<PlusTag /></span>
              <Input className="input flex-1 mono text-[12px]" placeholder="x-tenant-secret, nationalId" value={rules[s].keys} onChange={(e) => set(s, { keys: e.target.value })} /></div>}
            {rules[s].patterns.map((p, i) => (
              <div key={i} className="flex items-center gap-2"><span className="text-mute w-[90px] shrink-0">{i === 0 ? 'Patterns' : ''}</span>
                <Input className="input w-[120px] mono text-[12px]" placeholder="order" value={p.name} onChange={(e) => set(s, { patterns: rules[s].patterns.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
                <Input className="input flex-1 mono text-[12px]" placeholder="ORD-\d{6}" value={p.pattern} onChange={(e) => set(s, { patterns: rules[s].patterns.map((x, j) => (j === i ? { ...x, pattern: e.target.value } : x)) })} />
                <button className="btn h-7 px-2" title="Remove" onClick={() => set(s, { patterns: rules[s].patterns.filter((_, j) => j !== i) })}><Trash2 size={13} /></button>
              </div>
            ))}
            {own && <button className="link text-[12px] self-start inline-flex items-center gap-1" onClick={() => set(s, { patterns: [...rules[s].patterns, { name: '', pattern: '' }] })}><Plus size={12} />Add a pattern (replaced by [NAME])<PlusTag /></button>}
          </div>
        ); })()}
        <div className="flex items-center gap-3">
          {manage ? <button className="btn btn-primary h-8" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save all rules'}</button> : <RoleNote perm="settings.manage" what="changing redaction rules" />}
          {msg && <span className={msg.ok ? 'text-good' : 'text-bad'}>{msg.text}</span>}
          <span className="text-mute ml-auto">Apps with the Node.js SDK also take everything out in the app, before sending (<span className="mono">redaction</span> option).</span>
        </div>
        {data.summary.some((r) => r.signal === tab) && (
          <div className="flex flex-col gap-1.5 mt-1 w-full max-w-[680px]">
            <div className="text-mute">Taken out of {SIGNALS.find(([k]) => k === tab)![1].toLowerCase()} in the last 30 days</div>
            <table className="w-full text-[12px]">
              <thead><tr className="text-mute text-left"><th className="font-normal py-1">What</th><th className="font-normal text-right">In the app</th><th className="font-normal text-right">At the collector</th></tr></thead>
              <tbody>{data.summary.filter((r) => r.signal === tab).map((r) => (
                <tr key={`${r.signal}-${r.kind}`} className="border-t border-line">
                  <td className="py-1">{KIND[r.kind] ?? <span className="mono">[{r.kind.toUpperCase()}]</span>}</td>
                  <td className="text-right tabular-nums">{num(r.sdk)}</td><td className="text-right tabular-nums">{num(r.collector)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}
