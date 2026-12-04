// The app's own 429 (rate-limited) answers: how many, over time with releases, who was limited, and whether
// it looks like a few heavy callers (the limit doing its job) or many light ones (the limit may be too tight).
import { useNavigate } from 'react-router-dom';
import { Gauge, ShieldAlert, Users, UserX } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { num, pct } from '../lib/format';
import { Card, StateTag } from './ui';
import { STATUS, TimeChart, type SeriesDef } from './charts';

export interface RateLimitData {
  limited: number; calls: number; share: number; users: number; usersCalling: number; anonymous: number;
  verdict: 'abuse' | 'too_tight' | 'mixed' | 'anonymous' | 'none';
  series: { bucketMs: number; points: { t: number; limited: number }[] };
  topUsers: { userId: string; limited: number; tenant: string | null }[];
  topTenants: { tenant: string; limited: number }[];
  routes: { service: string; name: string; limited: number }[];
}

const LIMITED: SeriesDef[] = [{ key: 'limited', label: '429 responses', color: STATUS.warn, type: 'bar' }];

const VERDICT: Record<Exclude<RateLimitData['verdict'], 'none'>, { tag: string; kind: 'serious' | 'warn' | 'neutral'; Icon: typeof Gauge; text: (d: RateLimitData) => string }> = {
  abuse: { tag: 'A few heavy callers', kind: 'serious', Icon: ShieldAlert,
    text: (d) => `${d.users === 1 ? 'One user makes' : `${d.users} users make`} almost all of the 429s. That looks like abuse, a bot or a client retrying in a loop: the limit is doing its job. Check those callers.` },
  too_tight: { tag: 'Many light callers', kind: 'warn', Icon: Users,
    text: (d) => `${num(d.users)} users hit the limit, none of them for more than a small share. Normal use is running into it: the limit may be too tight.` },
  mixed: { tag: 'Mixed', kind: 'neutral', Icon: Gauge,
    text: (d) => `${num(d.users)} users were limited, some much more than others. Look at the top callers before changing the limit.` },
  anonymous: { tag: 'Unknown callers', kind: 'neutral', Icon: UserX,
    text: () => 'Most limited requests have no user, so who is limited can\'t be told. Set the user (setUser, or getUserId) to see whether it\'s a few callers or many.' },
};

/** Shown only when the window has 429s. `name` and `service` narrow it to one route. */
export function RateLimitCard({ name, service, compact }: { name?: string; service?: string; compact?: boolean }) {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const { data } = useApi<RateLimitData>(`/api/ratelimited${win.q({ name: name ?? '', op_service: service ?? '' })}`, [win.tick, name, service]);
  if (!data || !data.limited) return null;
  const v = data.verdict === 'none' ? null : VERDICT[data.verdict];
  const markers = (win.meta?.versions || []).filter((x) => (service ? x.service === service : !win.service || x.service === win.service) && x.first > win.from && x.first < win.to)
    .map((x) => ({ t: x.first, label: service || win.service ? x.version : `${x.service}@${x.version}` }));
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Gauge size={14} style={{ color: STATUS.warn }} />Rate limited (429)</span>}
      sub={`${num(data.limited)} of ${num(data.calls)} requests (${pct(data.share)})${data.usersCalling ? ` · ${num(data.users)} of ${num(data.usersCalling)} users limited` : ''}`}
      right={v && <StateTag kind={v.kind}>{v.tag}</StateTag>}>
      <div className={`grid grid-cols-1 ${compact ? '' : '@4xl:grid-cols-[1.4fr_1fr]'} gap-4 p-4`}>
        <div className="flex flex-col gap-3 min-w-0">
          {v && (
            <div className="flex items-start gap-2.5 rounded-lg border border-line px-3 py-2.5 text-[12.5px] text-ink2 bg-[#191920]">
              <v.Icon size={15} className="mt-[1px] shrink-0" style={{ color: v.kind === 'serious' ? '#ff8a8a' : v.kind === 'warn' ? STATUS.warn : 'var(--color-mute)' }} />
              <span>{v.text(data)}</span>
            </div>
          )}
          <TimeChart data={data.series.points} series={LIMITED} height={120} fmt={(x) => num(x)} markers={markers} />
        </div>
        <div className="grid grid-cols-1 gap-3 content-start text-[12.5px]">
          {data.topUsers.length > 0 && (
            <div>
              <div className="text-mute text-[11.5px] mb-1">Most limited users</div>
              {data.topUsers.slice(0, 5).map((u) => (
                <button key={u.userId} type="button" onClick={() => nav(link(`/users/${encodeURIComponent(u.userId)}`))}
                  className="w-full flex items-center gap-2 py-1 hover:text-ink text-ink2 text-left">
                  <span className="mono truncate">{u.userId}</span>
                  {u.tenant && <span className="text-mute truncate text-[11.5px]">{u.tenant}</span>}
                  <span className="ml-auto tabular-nums">{num(u.limited)} <span className="text-mute text-[11px]">({pct((u.limited / data.limited) * 100)})</span></span>
                </button>
              ))}
              {data.anonymous > 0 && <div className="text-mute text-[11.5px] pt-1">{num(data.anonymous)} without a user</div>}
            </div>
          )}
          {!name && data.routes.length > 1 && (
            <div>
              <div className="text-mute text-[11.5px] mb-1">Routes</div>
              {data.routes.slice(0, 5).map((r) => (
                <button key={`${r.service}:${r.name}`} type="button" onClick={() => nav(link(`/operations/http/${encodeURIComponent(r.service)}/${encodeURIComponent(r.name)}`))}
                  className="w-full flex items-center gap-2 py-1 hover:text-ink text-ink2 text-left">
                  <span className="mono truncate">{r.name}</span>
                  <span className="ml-auto tabular-nums">{num(r.limited)}</span>
                </button>
              ))}
            </div>
          )}
          {data.topTenants.length > 1 && (
            <div>
              <div className="text-mute text-[11.5px] mb-1">Tenants</div>
              {data.topTenants.slice(0, 4).map((t) => (
                <div key={t.tenant} className="flex items-center gap-2 py-0.5 text-ink2"><span className="truncate">{t.tenant}</span><span className="ml-auto tabular-nums">{num(t.limited)}</span></div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
