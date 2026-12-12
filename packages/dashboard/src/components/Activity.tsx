// 0.27.4: who did what. <ChangedBy> on a page ("Resolved by Dana · 2h ago"), and Settings → Activity: every change
// in the last 7 days, by whom. The searchable, exportable audit log on top of it is Obzerver Plus.
import { useState } from 'react';
import { History, Bot } from 'lucide-react';
import { useApi } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Ago, Card, ErrorBox, Spinner } from './ui';
import { Select } from './form';

export interface ActivityEntry { id: number; ts: number; userId: number | null; userName: string; via: string; project: string | null; action: string; target: string | null; text: string }

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The latest change to one thing, as a line: "Resolved by Dana Levi · 2h ago". Nothing without accounts or changes. */
export function ChangedBy({ target, className = '' }: { target: string; className?: string }) {
  const { auth } = useAuth();
  const { data } = useApi<Record<string, ActivityEntry>>(auth?.user ? `/api/activity/last?targets=${encodeURIComponent(target)}` : null, [target]);
  const e = data?.[target];
  if (!e) return null;
  // "resolved an error" → "Resolved"; "set issue #4 to closed" stays whole.
  const verb = cap(e.text.replace(/ (an error|a secret leak)$/, ''));
  return <div className={`text-[12px] text-mute ${className}`}>{verb} by <span className="text-ink2">{e.userName}</span> · <Ago ts={e.ts} /></div>;
}

export function ActivityCard() {
  const [user, setUser] = useState('');
  const [project, setProject] = useState('');
  const q = new URLSearchParams({ ...(user ? { user } : {}), ...(project ? { project } : {}) }).toString();
  const { data, error } = useApi<{ days: number; entries: ActivityEntry[]; people: { id: number; name: string }[]; projects: { slug: string; name: string }[] }>(`/api/activity${q ? `?${q}` : ''}`, [q]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const projectName = (slug: string | null) => (slug ? data.projects.find((p) => p.slug === slug)?.name ?? slug : null);
  // One heading per day.
  const days = new Map<string, ActivityEntry[]>();
  for (const e of data.entries) {
    const d = new Date(e.ts).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
    days.set(d, [...(days.get(d) ?? []), e]);
  }
  return (
    <Card title={<span className="inline-flex items-center gap-2"><History size={14} className="text-mute" />Activity</span>} sub={`every change made in the last ${data.days} days, and who made it`}
      right={
        <div className="flex items-center gap-2">
          <Select className="select h-7 w-[170px] text-[12px]" aria-label="Person" value={user} onChange={(e) => setUser(e.target.value)}>
            <option value="">Everyone</option>{data.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
          {data.projects.length > 1 && (
            <Select className="select h-7 w-[170px] text-[12px]" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="">All projects</option>{data.projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
            </Select>
          )}
        </div>
      }>
      <div className="flex flex-col gap-4 text-[12.5px]">
        {data.entries.length === 0 && <div className="text-mute">Nothing changed{user || project ? ' for this filter' : ''} in the last {data.days} days.</div>}
        {[...days].map(([day, list]) => (
          <div key={day}>
            <div className="text-[11.5px] text-mute mb-1">{day}</div>
            {list.map((e) => (
              <div key={e.id} className="flex items-baseline gap-3 py-1.5 border-t border-line first:border-t-0">
                <span className="text-mute tabular-nums w-[64px] shrink-0 whitespace-nowrap">{new Date(e.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</span>
                <span className="flex-1"><span className="font-medium">{e.userName}</span> {e.text}{e.via === 'mcp' && <span className="text-mute inline-flex items-center gap-1 ml-1"><Bot size={11} />via MCP</span>}</span>
                {data.projects.length > 1 && <span className="text-mute shrink-0">{projectName(e.project) ?? 'Account-wide'}</span>}
              </div>
            ))}
          </div>
        ))}
        <div className="text-mute text-[12px] border-t border-line pt-2">Kept for 90 days. A searchable, exportable audit log with the full history comes with Obzerver Plus.</div>
      </div>
    </Card>
  );
}
