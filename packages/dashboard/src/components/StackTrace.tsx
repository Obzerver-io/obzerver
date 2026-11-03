import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

export interface Frame { fn: string; file: string; rel: string; line: number; col: number; inApp: boolean; context?: { start: number; lines: string[] } }

export function StackTrace({ frames, stack }: { frames: Frame[]; stack?: string }) {
  const [showAll, setShowAll] = useState(false);
  const [raw, setRaw] = useState(false);
  const list = showAll ? frames : frames.filter((f) => f.inApp);
  const shown = list.length ? list : frames.slice(0, 5);
  if (raw && stack) return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-end"><button className="btn h-6 text-[11px]" onClick={() => setRaw(false)}>Frames</button></div>
      <div className="code text-[11.5px]">{stack}</div>
    </div>
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-end gap-2">
        <label className="flex items-center gap-1.5 text-[11.5px] text-mute cursor-pointer"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> show library frames</label>
        {stack && <button className="btn h-6 text-[11px]" onClick={() => setRaw(true)}>Raw</button>}
      </div>
      {shown.map((f, i) => <FrameRow key={i} f={f} open={i === 0 && !!f.context} />)}
      {!shown.length && <div className="text-mute">No stack frames captured.</div>}
    </div>
  );
}

function FrameRow({ f, open: initial }: { f: Frame; open: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className={`rounded-lg border ${f.inApp ? 'border-line2' : 'border-line opacity-70'} overflow-hidden`}>
      <button className="w-full flex items-center gap-2 px-3 py-1.5 text-left bg-[#15151d] hover:bg-[#191922]" onClick={() => setOpen(!open)} disabled={!f.context}>
        {f.context ? (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : <span className="w-[13px]" />}
        <span className="mono text-[12px] font-medium">{f.fn}</span>
        <span className="mono text-[11.5px] text-mute truncate">{f.rel}:{f.line}:{f.col}</span>
        {f.inApp && <span className="pill !text-[10px] !py-0 ml-auto">in app</span>}
      </button>
      {open && f.context && (
        <div className="mono text-[12px] bg-[#0b0b0f] py-1.5 overflow-x-auto">
          {f.context.lines.map((l, i) => {
            const n = f.context!.start + i;
            const hit = n === f.line;
            return (
              <div key={i} className="flex whitespace-pre" style={hit ? { background: 'rgba(208,59,59,.16)', boxShadow: 'inset 2px 0 0 #d03b3b' } : undefined}>
                <span className="w-12 text-right pr-3 text-mute select-none shrink-0">{n}</span>
                <span style={{ color: hit ? '#ffd0d0' : '#c9c9d6' }}>{l || ' '}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
