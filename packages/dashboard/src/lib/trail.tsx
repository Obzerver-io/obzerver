// Breadcrumbs that follow the path you took, not the page's parent in the menu (0.31.0).
// Requests → GET /orders → a trace → TypeError shows exactly that, and each crumb returns to that page as you left it
// (its tab, filters and range). A page opened from a link or a refresh starts from its section.
import { useMemo, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronRight, ChevronLeft } from 'lucide-react';

export interface Crumb { path: string; label: string }
const KEY = 'obz-trail';
const MAX = 6;

const read = (): Crumb[] => { try { const v = JSON.parse(sessionStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const write = (t: Crumb[]) => { try { sessionStorage.setItem(KEY, JSON.stringify(t.slice(-MAX))); } catch { /* storage off: crumbs fall back to the section */ } };
const pathOf = (p: string) => p.split('?')[0].replace(/\/+$/, '') || '/';

/** Where the page you're on sits in the path you took: the crumbs before it. `fallback` = its section, for a fresh visit. */
export function useTrail(label: string | null | undefined, fallback: Crumb[]): Crumb[] {
  const loc = useLocation();
  const here = loc.pathname + loc.search;
  const before = useMemo(() => {
    const t = read();
    const i = t.findIndex((c) => pathOf(c.path) === pathOf(here));
    const prev = i >= 0 ? t.slice(0, i) : t;
    return prev.length ? prev : fallback;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.pathname]);
  useEffect(() => { if (label) write([...before, { path: here, label }]); }, [here, label, before]);
  return before;
}

/** Layout calls this on every navigation: a section page (one the menu opens, /errors, /requests) starts a new trail. */
export function useTrailSections(labelFor: (pathname: string) => string | null) {
  const loc = useLocation();
  useEffect(() => {
    if (loc.pathname.split('/').filter(Boolean).length > 1) return;
    const label = labelFor(loc.pathname);
    if (label) write([{ path: loc.pathname + loc.search, label }]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.pathname, loc.search]);
}

/** "Requests › GET /orders › Trace › TypeError": every crumb but the last is a link back to where you were. */
export function Trail({ label, fallback, current }: { label: string | null | undefined; fallback: Crumb[]; current?: React.ReactNode }) {
  const crumbs = useTrail(label, fallback);
  if (!crumbs.length) return null;
  const last = crumbs[crumbs.length - 1];
  return (
    <nav aria-label="Breadcrumb" className="-mb-2 flex items-center gap-1 text-[12px] text-mute min-w-0 flex-wrap">
      <Link to={last.path} className="phone-only inline-flex items-center gap-1 hover:text-ink hover:underline underline-offset-[3px] decoration-1"><ChevronLeft size={13} />{last.label}</Link>
      <span className="phone-hide flex items-center gap-1 min-w-0 flex-wrap">
        {crumbs.map((c, i) => (
          <span key={c.path + i} className="inline-flex items-center gap-1 min-w-0">
            <Link to={c.path} className="hover:text-ink hover:underline underline-offset-[3px] decoration-1 truncate max-w-[240px]" title={c.label}>{c.label}</Link>
            <ChevronRight size={12} className="opacity-60 shrink-0" />
          </span>
        ))}
        <span className="text-ink2 truncate max-w-[320px]" title={typeof current === 'string' ? current : label ?? undefined}>{current ?? label}</span>
      </span>
    </nav>
  );
}
