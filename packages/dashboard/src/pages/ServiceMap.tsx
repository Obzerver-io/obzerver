import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Network, Server, Database, Globe, Inbox } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty, KV } from '../components/ui';

const W = 980;
const NODE_W = 160;
const NODE_H = 46;

function health(rate: number) {
  if (rate > 5) return '#d03b3b';
  if (rate > 1) return '#e07a7a';
  return '#199e70';
}

export default function ServiceMap() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error } = useApi<any>(`/api/map${win.q()}`, [win.tick]);
  const [hover, setHover] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);

  const layout = useMemo(() => {
    if (!data) return null;
    const nodes: any[] = data.nodes;
    const edges: any[] = data.edges;
    const top = nodes.filter((n) => n.type === 'service' || n.type === 'queue');
    const deps = nodes.filter((n) => n.type === 'database' || n.type === 'external');
    // Layer = longest path from a root through service/queue edges.
    const layer = new Map<string, number>();
    for (const n of top) layer.set(n.id, n.type === 'queue' ? 0 : 1);
    for (let i = 0; i < top.length; i++) {
      for (const e of edges) {
        if (!layer.has(e.from) || !layer.has(e.to)) continue;
        const want = layer.get(e.from)! + 1;
        if (layer.get(e.to)! < want) layer.set(e.to, want);
      }
    }
    const used = [...new Set(layer.values())].sort((a, b) => a - b);
    const cols = used.map((l) => top.filter((n) => layer.get(n.id) === l));
    const colX = (i: number) => (cols.length === 1 ? W / 2 : 110 + (i * (W - 220)) / (cols.length - 1));
    const pos = new Map<string, { x: number; y: number }>();
    let topH = 0;
    cols.forEach((c, i) => c.forEach((n, j) => { pos.set(n.id, { x: colX(i), y: 60 + j * 90 }); topH = Math.max(topH, 60 + j * 90); }));
    // Dependencies in a band below, grouped under their caller.
    const depY = topH + 150;
    const owners = new Map<string, any[]>();
    for (const d of deps) {
      const caller = edges.filter((e) => e.to === d.id).sort((a, b) => b.calls - a.calls)[0];
      const k = caller ? caller.from : 'none';
      if (!owners.has(k)) owners.set(k, []);
      owners.get(k)!.push(d);
    }
    const order = [...owners.entries()].sort((a, b) => (pos.get(a[0])?.x ?? 0) - (pos.get(b[0])?.x ?? 0));
    const flat = order.flatMap(([, list]) => list);
    const perRow = Math.max(1, Math.floor((W - 40) / (NODE_W + 20)));
    flat.forEach((d, i) => {
      const row = Math.floor(i / perRow);
      const inRow = Math.min(perRow, flat.length - row * perRow);
      const idx = i % perRow;
      const span = inRow * (NODE_W + 20);
      pos.set(d.id, { x: (W - span) / 2 + idx * (NODE_W + 20) + NODE_W / 2, y: depY + row * 80 });
    });
    const height = Math.max(...[...pos.values()].map((p) => p.y), 100) + 70;
    return { nodes, edges, pos, height };
  }, [data]);

  if (error) return <ErrorBox error={error} />;
  if (!data || !layout) return <Spinner />;
  const active = hover || sel;
  const connected = (id: string) => !active || id === active || layout.edges.some((e: any) => (e.from === active && e.to === id) || (e.to === active && e.from === id));
  const selNode = sel ? layout.nodes.find((n: any) => n.id === sel) : null;
  const maxCalls = Math.max(1, ...layout.edges.map((e: any) => e.calls));
  const Icon = (t: string) => (t === 'service' ? Server : t === 'database' ? Database : t === 'queue' ? Inbox : Globe);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Network size={18} className="text-brand" />} title="Service map"
        sub="Drawn from real traffic: applications and queues left to right in call order, their databases and external hosts below. Line weight is volume; red means errors." />
      {layout.nodes.length === 0 ? <Card><Empty title="Nothing to draw yet" /></Card> : (
        <div className="grid grid-cols-1 xl:grid-cols-[1fr_300px] gap-3 items-start">
          <Card pad={false}>
            <div className="flex gap-4 px-4 pt-3 text-[11.5px] text-ink2">
              <span className="inline-flex items-center gap-1.5"><span className="w-4 h-[3px] rounded" style={{ background: '#199e70' }} />healthy</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-4 h-[3px] rounded" style={{ background: '#e07a7a' }} />&gt; 1% errors</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-4 h-[3px] rounded" style={{ background: '#d03b3b' }} />&gt; 5% errors</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-4 border-t-2 border-dashed" style={{ borderColor: '#7a7a90' }} />service → service (shared trace ids)</span>
            </div>
            <svg viewBox={`0 0 ${W} ${layout.height}`} className="w-full" style={{ minHeight: 360 }} onClick={() => setSel(null)}>
              {layout.edges.map((e: any) => {
                const a = layout.pos.get(e.from); const b = layout.pos.get(e.to);
                if (!a || !b) return null;
                const down = b.y > a.y + 40;
                const x1 = down ? a.x : a.x + NODE_W / 2; const y1 = down ? a.y + NODE_H / 2 : a.y;
                const x2 = down ? b.x : b.x - NODE_W / 2; const y2 = down ? b.y - NODE_H / 2 : b.y;
                const d = down ? `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}` : `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;
                const w = 1.2 + 4.5 * Math.sqrt(e.calls / maxCalls);
                const on = !active || e.from === active || e.to === active;
                const col = health(e.errorRate);
                const svcToSvc = e.from.startsWith('svc:') && e.to.startsWith('svc:');
                return (
                  <g key={e.from + e.to} opacity={on ? 1 : 0.12}>
                    <path d={d} fill="none" stroke={col} strokeOpacity={0.55} strokeWidth={w} strokeDasharray={svcToSvc ? '8 6' : undefined} />
                    <path d={d} fill="none" stroke="#ffffff" strokeOpacity={0.55} strokeWidth={Math.max(1, w / 2.5)} strokeLinecap="round" className="flow" style={{ strokeDasharray: '1 23', animationDuration: `${Math.max(0.5, 3 - 2.5 * (e.calls / maxCalls))}s` }} />
                    <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle" fontSize="11" fill="#9a9aab" paintOrder="stroke" stroke="#13131a" strokeWidth={4}>{num(e.calls)}{e.errorRate > 0 ? ` · ${pct(e.errorRate, 1)}` : ''}</text>
                  </g>
                );
              })}
              {layout.nodes.map((n: any) => {
                const p = layout.pos.get(n.id);
                if (!p) return null;
                const I = Icon(n.type);
                const col = health(n.errorRate);
                const isSel = sel === n.id;
                return (
                  <g key={n.id} transform={`translate(${p.x - NODE_W / 2},${p.y - NODE_H / 2})`} opacity={connected(n.id) ? 1 : 0.25} style={{ cursor: 'pointer' }}
                    onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover(null)} onClick={(ev) => { ev.stopPropagation(); setSel(n.id); }}>
                    <rect width={NODE_W} height={NODE_H} rx={10} fill="#16161e" stroke={isSel ? '#ff3d7f' : n.type === 'service' ? col : '#33333f'} strokeWidth={isSel ? 2 : 1.4} />
                    <foreignObject x={10} y={14} width={18} height={18}><I size={16} color={n.type === 'service' ? '#ececf1' : '#9a9aab'} /></foreignObject>
                    <text x={34} y={20} fontSize="13" fontWeight="600" fill="#ececf1">{n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label}</text>
                    <text x={34} y={36} fontSize="11" fill="#82829a">{n.type === 'service' ? `${num(n.calls)} req · ${ms(n.avg)}` : n.type === 'queue' ? `queue · ${num(n.calls)} jobs` : `${n.type === 'database' ? 'database' : 'external'} · ${num(n.calls)}`}</text>
                  </g>
                );
              })}
            </svg>
          </Card>
          <Card title={selNode ? selNode.label : 'Details'} sub={selNode?.type}>
            {!selNode ? <div className="text-mute text-[12.5px]">Hover a node to isolate its connections; click it for numbers.</div> : (
              <div className="flex flex-col gap-3">
                <KV items={[
                  ['Calls', num(selNode.calls)],
                  ['Errors', `${num(selNode.errors)} (${pct(selNode.errorRate)})`],
                  ...(selNode.avg != null ? [['Avg', ms(selNode.avg)]] as [string, string][] : []),
                ]} />
                <div>
                  <div className="text-mute text-[11px] uppercase tracking-wider mb-1">Callers</div>
                  {layout.edges.filter((e: any) => e.to === selNode.id).map((e: any) => <div key={e.from} className="flex justify-between text-[12px] py-0.5"><span>{layout.nodes.find((n: any) => n.id === e.from)?.label}</span><span className="tabular-nums text-ink2">{num(e.calls)} · {ms(e.avg)}</span></div>)}
                  {!layout.edges.some((e: any) => e.to === selNode.id) && <div className="text-mute text-[12px]">—</div>}
                </div>
                <div>
                  <div className="text-mute text-[11px] uppercase tracking-wider mb-1">Calls out to</div>
                  {layout.edges.filter((e: any) => e.from === selNode.id).map((e: any) => <div key={e.to} className="flex justify-between text-[12px] py-0.5"><span className="truncate">{layout.nodes.find((n: any) => n.id === e.to)?.label}</span><span className="tabular-nums text-ink2">{num(e.calls)} · {ms(e.avg)}</span></div>)}
                  {!layout.edges.some((e: any) => e.from === selNode.id) && <div className="text-mute text-[12px]">—</div>}
                </div>
                {selNode.type === 'service' && <button className="btn" onClick={() => nav(`/requests?service=${encodeURIComponent(selNode.label)}${win.range !== 'custom' ? `&range=${win.range}` : ''}`)}>View requests</button>}
                {selNode.type === 'database' && <button className="btn" onClick={() => nav(link('/queries'))}>View statements</button>}
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
