import { Trail } from '../lib/trail';
import { useState } from 'react';
import { useParams, Link, useSearchParams } from 'react-router-dom';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty, Pager, usePageSize } from '../components/ui';
import { SessionHeader, SessionActionRows, LastSeen, type Session } from '../components/sessions';

/** One session's actions, loaded when it opens. */
function SessionActions({ id, n }: { id: string; n: number }) {
  const win = useWin();
  const q = win.q();
  const { data, error } = useApi<any>(`/api/users/${encodeURIComponent(id)}/sessions${q}${q ? '&' : '?'}session=${n}`, [win.tick, n]);
  if (error) return <div className="px-4 py-3 text-[#ff8a8a] text-[12px] border-b border-line">{error.message}</div>;
  if (!data?.session) return <div className="py-3 border-b border-line"><Spinner /></div>;
  return <div className="bg-[#0f0f15] border-b border-line"><SessionActionRows items={data.session.items} /></div>;
}

/** Every session of one user in the window, newest first, in pages; a session opens under itself, one at a time. */
export default function UserSessions() {
  const { id = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
  const [qs, setQs] = useSearchParams();
  const open = Number(qs.get('session')) || 0;
  const [size, saveSize] = usePageSize();
  const [page, setPage] = useState(0);
  const base = `/api/users/${encodeURIComponent(id)}`;
  const { data, error } = useApi<any>(`${base}/sessions${win.q()}`, [win.tick]);
  const head = useApi<any>(`${base}${win.q()}`, [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const sessions: Session[] = data.sessions;
  const pages = Math.max(1, Math.ceil(sessions.length / size));
  const at = Math.min(page, pages - 1);
  const shown = sessions.slice(at * size, at * size + size);
  // Opening a session closes the one that was open; clicking the open one closes it.
  const toggle = (n: number) => { const next = new URLSearchParams(qs); if (n === open) next.delete('session'); else next.set('session', String(n)); setQs(next, { replace: true }); };
  return (
    <div className="flex flex-col gap-4 @5xl:w-4/5">
      <Trail label="Sessions" fallback={[{ path: link('/users'), label: 'Users' }, { path: link(`/users/${encodeURIComponent(id)}`), label: id }]} />
      <PageHeader title="Sessions" sub={<>{id} · {num(sessions.length)} {sessions.length === 1 ? 'session' : 'sessions'} in this window · a new session starts after 30 minutes without actions</>} right={head.data && <LastSeen ts={head.data.lastSeen} />} />
      <Card title="All sessions" sub="newest first · click a session to see its actions" pad={false}>
        {sessions.length === 0 ? <Empty title="No sessions in this window" /> : (
          <>
            <div className="border-t border-line">
              {shown.map((s) => (
                <div key={s.n}>
                  <SessionHeader s={s} open={s.n === open} onClick={() => toggle(s.n)} />
                  {s.n === open && <SessionActions id={id} n={s.n} />}
                </div>
              ))}
            </div>
            <Pager total={sessions.length} page={at} size={size} onPage={setPage} onSize={(n) => { saveSize(n); setPage(0); }} noun="sessions" />
          </>
        )}
      </Card>
    </div>
  );
}
