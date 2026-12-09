import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Check, ChevronsUpDown, FolderKanban, Plus } from 'lucide-react';
import { useApi } from '../lib/api';
import { useCan } from '../lib/auth';

export interface ProjectInfo { slug: string; name: string; isDefault: boolean; apps: number; lastSeen: number | null }

/** URL for a project's page, keeping the time range. The default project has no ?project=. */
export function projectHref(slug: string, path = '/', sp?: URLSearchParams): string {
  const q = new URLSearchParams();
  if (slug !== 'default') q.set('project', slug);
  const range = sp?.get('range');
  if (range) q.set('range', range);
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

export function ProjectSwitcher() {
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const current = sp.get('project') || 'default';
  const { data } = useApi<ProjectInfo[]>('/api/projects', [current]);
  const [open, setOpen] = useState(false);
  const manage = useCan()('projects.manage');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);
  const cur = data?.find((p) => p.slug === current);
  const go = (to: string) => { setOpen(false); nav(to); };
  return (
    <div ref={ref} className="relative px-2 pt-2">
      <button className="w-full flex items-center gap-2 h-[34px] px-2 rounded-md border border-line hover:border-line2 bg-[#121219] text-left"
        onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}>
        <FolderKanban size={14} className="text-mute shrink-0" />
        <span className="flex-1 min-w-0">
          <span className="block text-[10px] uppercase tracking-wider text-mute leading-none mb-0.5">Project</span>
          <span className="block truncate text-[12.8px] leading-tight">{cur?.name ?? (data ? current : '…')}</span>
        </span>
        <ChevronsUpDown size={13} className="text-mute shrink-0" />
      </button>
      {open && (
        <div className="absolute left-2 right-2 top-[calc(100%+4px)] z-30 rounded-lg border border-line2 bg-[#15151d] shadow-xl py-1" role="listbox">
          {data?.map((p) => (
            <button key={p.slug} role="option" aria-selected={p.slug === current} onClick={() => go(projectHref(p.slug, '/', sp))}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-[#1d1d27]">
              <span className="w-3.5 shrink-0">{p.slug === current && <Check size={13} className="text-brand" />}</span>
              <span className="flex-1 min-w-0"><span className="block truncate text-[12.8px]">{p.name}</span><span className="block text-mute text-[11px]">{p.apps} app{p.apps === 1 ? '' : 's'}</span></span>
            </button>
          ))}
          <div className="border-t border-line my-1" />
          {manage && <button onClick={() => go(`${projectHref(current, '/projects', sp)}${current === 'default' && !sp.get('range') ? '?' : '&'}new=1`)} className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-[#1d1d27] text-[12.8px]"><Plus size={13} className="ml-0.5" />New project</button>}
          <button onClick={() => go(projectHref(current, '/projects', sp))} className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-[#1d1d27] text-[12.8px] text-ink2"><span className="w-3.5" />{manage ? 'Manage projects' : 'All projects'}</button>
        </div>
      )}
    </div>
  );
}
