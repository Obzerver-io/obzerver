// Supabase: supabase-js reads and writes tables over HTTP (PostgREST, under /rest/v1/). Each call is recorded as the
// query it stands for (`events.select`) rather than as a GET to a host, with no values: `events?select=*&id=eq.?`.

export interface PostgrestCall { name: string; table: string; statement: string }

const VERBS: Record<string, string> = { GET: 'select', HEAD: 'select', POST: 'insert', PATCH: 'update', DELETE: 'delete' };
/** Parameters that hold names, not values. */
const NAMES = new Set(['select', 'order', 'columns', 'on_conflict']);
/** A filter's operator, kept: `eq.`, `not.in.`, `fts(english).`, `like(any).` */
const OPERATOR = /^(?:not\.)?[a-z]+(?:\([a-z_]+\))?\./;

/** The query a Supabase REST call makes, or null when the call isn't one. */
export function postgrestCall(method: string, pathname: string, search: string, prefer?: string | null): PostgrestCall | null {
  const m = /\/rest\/v1\/(rpc\/)?([^/?]+)\/?$/.exec(pathname);
  if (!m) return null;
  let table = m[2];
  try { table = decodeURIComponent(table); } catch { /* as it came */ }
  const params: string[] = [];
  for (const [k, v] of new URLSearchParams(search)) {
    if (params.length >= 30) break;
    // A function's arguments are all values; so is anything that isn't a filter with a known shape.
    params.push(`${k}=${!m[1] && NAMES.has(k) ? v : !m[1] ? `${OPERATOR.exec(v)?.[0] ?? ''}?` : '?'}`);
  }
  const verb = m[1] ? 'rpc' : method === 'POST' && /resolution=/.test(prefer ?? '') ? 'upsert' : VERBS[method] ?? method.toLowerCase();
  const query = params.length ? `?${params.join('&')}` : '';
  return { name: `${table}.${verb}`, table, statement: `${table}.${verb}${query}`.slice(0, 2000) };
}

/** PostgREST names its error in a header too: `proxy-status: PostgREST; error=PGRST116`. */
export function postgrestCode(proxyStatus: string | null | undefined): string | null {
  return /\berror="?([A-Za-z0-9]+)/.exec(proxyStatus ?? '')?.[1] ?? null;
}

/** Rows returned, from `content-range: 0-24/*`. */
export function postgrestRows(contentRange: string | null | undefined): number | undefined {
  const m = /^(\d+)-(\d+)\//.exec(contentRange ?? '');
  return m ? Number(m[2]) - Number(m[1]) + 1 : undefined;
}
