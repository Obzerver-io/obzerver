// 0.28.0: Settings → Plus. Which plan this Obzerver is on, how much of Free's limits is used, and the license.
import { useState } from 'react';
import { Gem, Check, AlertTriangle } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useCan } from '../lib/auth';
import { Card, ErrorBox, Spinner, StateTag } from './ui';
import { Textarea } from './form';
import { UsageBar } from './Plan';

interface Limits { accounts: number | null; projects: number | null; slosPerProject: number | null; statusPagesPerProject: number | null; historyDays: number; statusBranding: boolean }
interface PlusData {
  tier: 'free' | 'plus'; limits: Limits; free: Limits; licensee?: string; email?: string; expires?: number | null; problem?: string;
  package: { name: string; version: string } | null; licenseFrom: 'settings' | 'env' | 'file' | null;
  used: { accounts: number; projects: number; slosPerProject: number; statusPagesPerProject: number; historyDays: number };
}

/** What Plus adds, in short (the full table: docs/plus.md). */
const PLUS_ADDS = [
  'Unlimited accounts and projects, roles per project, any OIDC provider, join by email domain',
  'Months of history and baselines, comparing releases in the Profiler',
  'Unlimited SLOs and status pages, without "Powered by Obzerver"',
  'From 0.28.1: SQL Server collector, LLM billing and budgets, tenant isolation, audit log, AI governance',
  'Windows and IIS monitoring',
];

const ROWS: { key: keyof PlusData['used']; label: string }[] = [
  { key: 'accounts', label: 'Accounts (and pending invites)' },
  { key: 'projects', label: 'Projects' },
  { key: 'slosPerProject', label: 'SLOs in a project' },
  { key: 'statusPagesPerProject', label: 'Status pages in a project' },
];

export function PlusCard() {
  const owner = useCan()('projects.manage');
  const { data, error, reload } = useApi<PlusData>('/api/plus');
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const plus = data.tier === 'plus';
  const until = data.expires ? new Date(data.expires).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null;
  return (
    <>
      <Card title={<span className="inline-flex items-center gap-2"><Gem size={14} className="text-brand" />{plus ? 'Obzerver Plus' : 'Obzerver Free'}</span>}
        sub={plus ? `licensed to ${data.licensee}${until ? `, until ${until}` : ''}` : 'everything one team needs; Plus lifts these limits'}
        right={<StateTag kind={plus ? 'good' : 'neutral'}>{plus ? 'Plus' : 'Free'}</StateTag>}>
        <div className="flex flex-col gap-4 text-[12.5px]">
          {data.problem && (
            <div className="flex items-start gap-2 rounded-md border border-[#5a4a2a] bg-[#1b1710] px-3 py-2 text-[#e8c987]"><AlertTriangle size={14} className="mt-0.5 shrink-0" />{data.problem}</div>
          )}
          <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-x-8 gap-y-3">
            {ROWS.map((r) => {
              const max = data.limits[r.key as keyof Limits] as number | null;
              const used = data.used[r.key];
              return (
                <div key={r.key}>
                  <div className="flex justify-between"><span className="text-ink2">{r.label}</span><span className="tabular-nums">{used}{max != null ? <span className="text-mute"> of {max}</span> : <span className="text-mute"> · no limit</span>}</span></div>
                  {max != null && <div className="mt-1"><UsageBar used={Math.min(used, max)} included={max} height={6} /></div>}
                  {max != null && used > max && <div className="text-[11.5px] text-[#e8c987] mt-1">More than Free allows: the existing ones keep working, new ones need Plus.</div>}
                </div>
              );
            })}
            <div className="flex justify-between"><span className="text-ink2">History and baselines kept</span><span className="tabular-nums">{data.used.historyDays} days{!plus && <span className="text-mute"> (Free: up to {data.free.historyDays})</span>}</span></div>
            <div className="flex justify-between"><span className="text-ink2">"Powered by Obzerver" on status pages</span><span>{data.limits.statusBranding ? 'shown' : 'hidden'}</span></div>
          </div>
          {!plus && (
            <div className="border-t border-line pt-3">
              <div className="font-medium mb-1.5">What Plus adds</div>
              <ul className="flex flex-col gap-1">{PLUS_ADDS.map((a) => <li key={a} className="flex gap-2 text-ink2"><Check size={13} className="text-brand mt-0.5 shrink-0" />{a}</li>)}</ul>
            </div>
          )}
        </div>
      </Card>

      <Card title="License" sub={data.package ? `Obzerver Plus ${data.package.version} is installed next to this server` : 'Obzerver Plus is a package installed next to the server, with a license'}>
        <div className="flex flex-col gap-3 text-[12.5px]">
          {!data.package && <div className="text-ink2">Install <span className="mono">@obzerver/plus</span> where the server runs (or point <span className="mono">OBZERVER_PLUS_MODULE</span> at it), restart, then add the license here.</div>}
          {data.licenseFrom === 'env' || data.licenseFrom === 'file'
            ? <div className="text-ink2">The license comes from <span className="mono">{data.licenseFrom === 'env' ? 'OBZERVER_LICENSE' : 'OBZERVER_LICENSE_FILE'}</span>. A license added here takes its place.</div>
            : null}
          {owner ? (
            <>
              <Textarea className="input mono text-[11.5px] min-h-[76px]" placeholder="OBZPLUS1.…" value={text} onChange={(e) => setText(e.target.value)} />
              <div className="flex items-center gap-2">
                <button className="btn btn-primary h-8" disabled={busy || !text.trim()} onClick={async () => {
                  setBusy(true); setErr('');
                  try { await api('/api/plus/license', { method: 'PUT', json: { license: text } }); setText(''); reload(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
                }}>{plus ? 'Replace license' : 'Add license'}</button>
                {data.licenseFrom === 'settings' && <button className="btn btn-ghost h-8" onClick={async () => { if (confirm('Remove the license? This Obzerver goes back to Free: nothing is deleted, but nothing new past Free\'s limits.')) { await api('/api/plus/license', { method: 'DELETE' }); reload(); } }}>Remove license</button>}
                {err && <span className="text-bad">{err}</span>}
              </div>
            </>
          ) : <div className="text-mute">Owners add and remove the license.</div>}
        </div>
      </Card>
    </>
  );
}
