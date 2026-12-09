import { useState } from 'react';
import { KeyRound, Plus, Trash2, RotateCw, TriangleAlert, X } from 'lucide-react';
import { api } from '../lib/api';
import { useCan, RoleNote } from '../lib/auth';
import { time } from '../lib/format';
import { Card, CopyButton, DataTable, Seg, Ago } from './ui';
import { Input, Select } from './form';
import { confirm } from './feedback';

export interface KeyInfo {
  id: number; name: string; kind: 'ingest' | 'read'; prefix: string; environment: string | null; expires: number | null;
  created: number; lastUsed: number | null; revoked: boolean; expired: boolean;
}

/** A key just created: the only time it can be seen, so it says so loudly. */
export function NewKeyBanner({ k, endpoint, onClose }: { k: { key: string; info: KeyInfo }; endpoint: string; onClose?: () => void }) {
  const usage = k.info.kind === 'read'
    ? `curl -H "Authorization: Bearer ${k.key}" ${endpoint}/api/overview`
    : `OBZERVER_KEY=${k.key}\nOBZERVER_ENDPOINT=${endpoint}${k.info.environment ? `\nOBZERVER_ENV=${k.info.environment}` : ''}`;
  return (
    <div className="rounded-lg border border-[#3b3315] bg-[#1d1a0e] p-3.5 flex flex-col gap-2.5">
      <div className="flex items-start gap-2 text-[12.5px]">
        <TriangleAlert size={14} className="text-[#f5c04e] mt-0.5 shrink-0" />
        <div className="flex-1"><b>Copy “{k.info.name}” now.</b> <span className="text-ink2">Only its hash is stored, so it can't be shown again. Lost it? Rotate it.</span></div>
        {onClose && <button className="text-mute hover:text-ink" onClick={onClose} title="Done"><X size={14} /></button>}
      </div>
      <div className="flex items-center gap-2"><div className="code flex-1 !py-2 break-all">{k.key}</div><CopyButton text={k.key} className="btn h-8" /></div>
      <div>
        <div className="flex items-center justify-between mb-1"><span className="text-mute text-[11.5px]">{k.info.kind === 'read' ? 'Read the API with it' : 'Start an app with it'}</span><CopyButton text={usage} className="btn h-6 text-[11px]" /></div>
        <div className="code !text-[11.5px]">{usage}</div>
      </div>
    </div>
  );
}

const EXPIRY = [{ id: '', label: 'Never expires' }, { id: '30', label: '30 days' }, { id: '90', label: '90 days' }, { id: '365', label: '1 year' }];

export function KeysCard({ keys, endpoint, ingestRate, reload }: { keys: KeyInfo[]; endpoint: string; ingestRate?: number; reload: () => void }) {
  const manage = useCan()('keys.manage');
  const [kind, setKind] = useState<'ingest' | 'read'>('ingest');
  const [name, setName] = useState('');
  const [env, setEnv] = useState('');
  const [days, setDays] = useState('');
  const [err, setErr] = useState('');
  const [fresh, setFresh] = useState<{ key: string; info: KeyInfo } | null>(null);
  const create = async () => {
    setErr('');
    try {
      const r = await api<{ key: string; info: KeyInfo }>('/api/keys', { method: 'POST', json: { name, kind, environment: kind === 'ingest' ? env || null : null, expiresInDays: days ? Number(days) : null } });
      setFresh(r); setName(''); setEnv(''); reload();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card title={<span className="inline-flex items-center gap-2"><KeyRound size={14} />API keys</span>}
      sub={`Ingest keys send telemetry (optionally only for one environment); read keys let scripts and CI read the API. Each key is shown once and stored as a hash.${ingestRate ? ` Up to ${ingestRate} requests/s per ingest key.` : ''}`} pad={false}>
      <div className="px-4 pt-3 flex flex-col gap-3">
        {!manage ? <RoleNote perm="keys.manage" what="creating, rotating and revoking keys" /> : <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <Seg value={kind} onChange={setKind} options={[{ id: 'ingest', label: 'Ingest' }, { id: 'read', label: 'Read' }]} />
          <Input className="input h-7 w-36" placeholder={kind === 'read' ? 'Name, e.g. ci' : 'Name, e.g. prod api'} value={name} onChange={(e) => setName(e.target.value)} />
          {kind === 'ingest' && <Input className="input h-7 w-40" placeholder="Any environment" title="Only accept telemetry from apps reporting this environment (OBZERVER_ENV or NODE_ENV)" value={env} onChange={(e) => setEnv(e.target.value)} />}
          <Select className="select h-7" value={days} onChange={(e) => setDays(e.target.value)} aria-label="Expiry">{EXPIRY.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</Select>
          <button className="btn btn-primary h-7"><Plus size={13} />Create key</button>
          {err && <span className="text-[12px] text-[#ff8a8a]">{err}</span>}
        </form>}
        {fresh && <NewKeyBanner k={fresh} endpoint={endpoint} onClose={() => setFresh(null)} />}
      </div>
      <div className="pt-2">
        <DataTable rows={keys} cols={[
          { key: 'n', label: 'Name', render: (k: KeyInfo) => <span className={k.revoked || k.expired ? 'line-through text-mute' : ''}>{k.name}</span> },
          { key: 't', label: 'Kind', render: (k: KeyInfo) => <span className={`pill !text-[11px] ${k.kind === 'read' ? 'text-[#7fb2f0]' : ''}`}>{k.kind === 'read' ? 'read' : 'ingest'}</span> },
          { key: 'k', label: 'Key', render: (k: KeyInfo) => <span className="mono text-[11.5px] text-ink2">{k.prefix}…</span> },
          { key: 'e', label: 'Environment', render: (k: KeyInfo) => k.kind === 'read' ? <span className="text-mute">—</span> : k.environment ? <span className="mono text-[11.5px]">{k.environment}</span> : <span className="text-mute">any</span> },
          { key: 'x', label: 'Expires', render: (k: KeyInfo) => k.expires ? <span className={k.expired ? 'text-[#ff8a8a]' : 'text-ink2'} title={time(k.expires, true)}>{k.expired ? 'expired' : time(k.expires, true).split(' ')[0]}</span> : <span className="text-mute">never</span> },
          { key: 'u', label: 'Last used', render: (k: KeyInfo) => <span className="text-mute">{k.lastUsed ? <Ago ts={k.lastUsed} /> : 'never'}</span> },
          { key: 'a', label: '', render: (k: KeyInfo) => k.revoked ? <span className="text-mute">revoked</span> : !manage ? null : (
            <div className="flex justify-end gap-1">
              <button className="btn btn-ghost h-7 px-2" title="Rotate: a new key with the same settings; this one stops working" onClick={async () => {
                if (!await confirm(`Rotate "${k.name}"? You get a new key, and apps using the old one stop reporting until they get it.`)) return;
                setFresh(await api(`/api/keys/${k.id}/rotate`, { method: 'POST' })); reload();
              }}><RotateCw size={13} /></button>
              <button className="btn btn-ghost h-7 px-2" title="Revoke" onClick={async () => { if (await confirm(`Revoke "${k.name}"? ${k.kind === 'read' ? 'Scripts' : 'Apps'} using it stop working.`)) { await api(`/api/keys/${k.id}`, { method: 'DELETE' }); reload(); } }}><Trash2 size={13} /></button>
            </div>
          ) },
        ]} />
      </div>
    </Card>
  );
}
