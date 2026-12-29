// @obzerver/next (0.32.0): Next.js for Obzerver, next to @obzerver/node. Two one-liners, no other setup:
//
//   // instrumentation.ts
//   export { register, onRequestError } from '@obzerver/next';
//
//   // next.config.ts
//   import { withObzerver } from '@obzerver/next';
//   export default withObzerver({ /* your config */ });
//
// What it adds over a plain Node.js server:
// - Routes by Next.js's own name: `GET /orders/[id]` (pages and route handlers), from the spans Next.js reports through
//   the OpenTelemetry API. Obzerver takes them in through a minimal tracer of its own; no OpenTelemetry SDK is needed.
// - Server actions by name: `ACTION createOrder`, from the `Next-Action` header and the build's
//   server-reference manifest (file and export name), instead of every action being `POST /the-page`.
// - Middleware (proxy.ts, middleware.ts) as a step of the request, with its time.
// - Errors Next.js catches while rendering (onRequestError), with their route and where they happened.
// - Server stack traces through source maps: withObzerver turns on Next.js's server source maps, and the SDK has Node
//   use them.
// - (0.32.2) Inside a request: the render as a step (`render`), with the queries and fetches it ran inside it, so a
//   route's time splits into middleware, render and data. Next.js's data cache: each cached fetch as a lookup that hit
//   or missed. Its page cache (ISR): whether a page was served from it, and pages regenerated in the background as jobs
//   (`revalidate /blog/[slug]`).
// - (0.32.4) The two other caches: `unstable_cache` and `'use cache'` functions, each call a lookup that hit or missed,
//   named after its function (`unstable_cache getCategories`, `'use cache' getFeatured`).
// Only the Node.js runtime is covered; on the Edge runtime these do nothing.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { adapter, type AdapterRequest } from '@obzerver/node/adapter';
import type { ObzerverOptions } from '@obzerver/node';

const isNode = () => !process.env.NEXT_RUNTIME || process.env.NEXT_RUNTIME === 'nodejs';

// ---------------------------------------------------------------- server actions

interface ActionInfo { name: string; file: string; /** a 'use cache' function: its place in its file (0.32.4) */ cacheIndex?: number }
let manifest: { file: string; mtime: number; actions: Map<string, ActionInfo> } | null = null;

/** The build's server actions by id, from <distDir>/server/server-reference-manifest.json (read again when it changes). */
function actions(): Map<string, ActionInfo> {
  const file = path.resolve(process.cwd(), process.env.OBZERVER_NEXT_DIST_DIR || '.next', 'server', 'server-reference-manifest.json');
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (manifest && manifest.file === file && manifest.mtime === mtime) return manifest.actions;
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as { node?: Record<string, { filename?: string; exportedName?: string }>; edge?: Record<string, { filename?: string; exportedName?: string }> };
    const out = new Map<string, ActionInfo>();
    const inline = new Map<string, number>();
    for (const [id, a] of [...Object.entries(m.node ?? {}), ...Object.entries(m.edge ?? {})]) {
      const fileName = a.filename ?? '';
      // Actions written inline in a component are compiled as $$RSC_SERVER_ACTION_<n>: named after their file instead.
      // Inline ones are numbered by the compiler in the order they appear in the file ($$RSC_SERVER_ACTION_0, _1…).
      const cache = /^\$\$RSC_SERVER_CACHE_(\d+)$/.exec(a.exportedName ?? '');
      if (cache) { out.set(id, { name: fileName, file: fileName, cacheIndex: Number(cache[1]) }); continue; } // 'use cache' (0.32.4)
      const isInline = !a.exportedName || a.exportedName.startsWith('$$');
      const k = isInline ? Number(/(\d+)$/.exec(a.exportedName ?? '')?.[1] ?? (inline.get(fileName) ?? 0)) + 1 : 0;
      if (isInline) inline.set(fileName, k);
      out.set(id, { name: isInline ? `${fileName || 'inline'} (inline ${k})` : a.exportedName!, file: fileName });
    }
    manifest = { file, mtime, actions: out };
    return out;
  } catch { return manifest?.actions ?? new Map(); }
}

/** A request carrying `Next-Action` ran a server action: `ACTION createOrder`. */
export function nameAction(trace: AdapterRequest, req: Pick<IncomingMessage, 'headers'>): void {
  const id = req.headers['next-action'];
  if (typeof id !== 'string' || !id) return;
  const a = actions().get(id);
  trace.method = 'ACTION';
  trace.operationId = a?.name ?? `unknown action ${id.slice(0, 8)}`;
}

// ---------------------------------------------------------------- Next.js's caches (0.32.2)

/** Shown as the "database" these lookups went to, as Redis is for its own. */
export const CACHE_SYSTEM = 'nextjs';

/** A fetch Next.js's data cache answered or not, as the lookup's statement: `GET https://api.example.com/products`
 *  (no query string: it can carry ids and tokens, and the same endpoint should read as one). */
export function fetchStatement(attrs: Attrs): string | null {
  const url = attrs['http.url'];
  if (typeof url !== 'string' || !url) return null;
  try { const u = new URL(url); return `${String(attrs['http.method'] || 'GET').toUpperCase()} ${u.origin}${u.pathname}`; } catch { return null; }
}

/** The page cache (ISR, static pages): `x-nextjs-cache` on the response says whether the page came from it. */
export function markPageCache(trace: AdapterRequest, _req: unknown, res: Pick<ServerResponse, 'getHeader'> | undefined): void {
  const h = res?.getHeader?.('x-nextjs-cache');
  const v = typeof h === 'string' ? h.toUpperCase() : '';
  if (!v || !trace.route) return;
  // HIT: served from the cache. STALE: served from it too, and Next.js regenerates the page after. MISS, REVALIDATED:
  // rendered for this request.
  adapter.mark(trace, 'Next.js page cache', 'db', { system: CACHE_SYSTEM, statement: `page ${trace.route}`, hit: v === 'HIT' || v === 'STALE', cache: v.toLowerCase() });
}

// ---------------------------------------------------------------- Next.js's own spans

const NEXT_API = Symbol.for('opentelemetry.js.api.1');
type Attrs = Record<string, unknown>;

/** Strip Next.js's file suffix: `/orders/[id]/page` → `/orders/[id]`, `/api/hello/route` → `/api/hello`. */
export const nextRoute = (r: string): string => r.replace(/\/(page|route)$/, '') || '/';

/** Requests named from the request span's name, not from a route Next.js gave: a route that comes later replaces it. */
const namedFromSpan = new WeakSet<object>();

/**
 * What a Next.js span tells about the request it runs in. Exported for tests. `ended`: the span is ending. The request's
 * own span (BaseServer.handleRequest) is named after the route only once Next.js knows it; until then its name is the
 * raw path, and Next.js 15 even ends one such span (`GET /orders/42`) before the spans that carry the route. So its name
 * is taken only when it ends and nothing named the request yet, and a route a span gives later still wins.
 */
export function onNextSpan(trace: Pick<AdapterRequest, 'route'> | null, attrs: Attrs, name: string, ended = false): void {
  if (!trace) return;
  const route = attrs['next.route'];
  if (typeof route === 'string' && route && !route.startsWith('/_') && (!trace.route || namedFromSpan.has(trace))) {
    trace.route = nextRoute(route);
    namedFromSpan.delete(trace);
  }
  if (ended && attrs['next.span_type'] === 'BaseServer.handleRequest' && !trace.route && / \//.test(name)) {
    const r = name.slice(name.indexOf(' ') + 1);
    if (!r.startsWith('/_')) { trace.route = nextRoute(r); namedFromSpan.add(trace); }
  }
}

/**
 * A minimal OpenTelemetry tracer, registered as the global one when nothing else is: Next.js reports its spans through
 * `@opentelemetry/api`, and this turns them into route names and, for middleware, a step of the request.
 */
function installTracer(): boolean {
  const g = globalThis as Record<symbol, any>;
  // Each copy of @opentelemetry/api reads the global registry only when its minor version is at least the copy's own,
  // and a Next.js build carries several (1.6 in Next.js itself, 1.10 bundled into the server chunks). 1.99 is read by
  // every 1.x copy.
  const api = (g[NEXT_API] ??= { version: '1.99.0' });
  if (!/^1\.(\d{2,})\./.test(String(api.version)) || Number(String(api.version).split('.')[1]) < 99) api.version = '1.99.0';
  if (api.trace) return false; // the app runs its own OpenTelemetry SDK: leave it alone
  let n = 0;
  const tracer = {
    startSpan(name: string, opts: { attributes?: Attrs } = {}, _ctx?: unknown, active = false) {
      const attrs: Attrs = { ...(opts.attributes ?? {}) };
      let spanName = name;
      const trace = adapter.current();
      const id = (++n).toString(16).padStart(16, '0');
      const type = attrs['next.span_type'];
      if (type === 'BaseServer.handleRequest') patchCacheHandlers(); // registered after instrumentation: wrap on first use
      const mw = type === 'Middleware.execute' ? adapter.step('middleware', 'middleware', { framework: 'nextjs' }) : null;
      // A fetch through Next.js's data cache: a lookup, kept once Next.js says whether it hit.
      const lookup = type === 'AppRender.fetch' && trace ? adapter.step('Next.js data cache', 'db', { system: CACHE_SYSTEM }) : null;
      // A page rendered on demand: Next.js starts this span without making it current (it ends once the HTML has
      // streamed), so the queries and fetches it ran are taken in when it ends. Rendered through startActiveSpan
      // (prerendering), it is a step already: see there.
      const render = type === 'AppRender.getBodyResult' && trace && !active ? adapter.step('render', 'function', { framework: 'nextjs' }) : null;
      onNextSpan(trace, attrs, spanName);
      const span = {
        spanContext: () => ({ traceId: trace?.traceId ?? '0'.repeat(32), spanId: id, traceFlags: 1 }),
        setAttribute(k: string, v: unknown) { attrs[k] = v; return span; },
        setAttributes(a: Attrs) { Object.assign(attrs, a); return span; },
        addEvent() { return span; }, addLink() { return span; }, addLinks() { return span; },
        setStatus() { return span; },
        updateName(x: string) { spanName = x; return span; },
        isRecording: () => true,
        recordException(e: unknown) { mw?.fail(e); },
        end() {
          onNextSpan(trace, attrs, spanName, true); mw?.finish(); render?.finishAdopting();
          if (lookup) {
            const status = attrs['next.fetch.cache_status'];
            const statement = fetchStatement(attrs);
            if ((status === 'hit' || status === 'miss') && statement) {
              lookup.set({ statement, hit: status === 'hit' });
              // A miss's time is the fetch that follows it, already a step of its own.
              if (status === 'miss') lookup.instant(); else lookup.finish();
            } else lookup.drop(); // not cached (no-store, revalidate 0): only the fetch itself
          }
        },
      };
      return span;
    },
    startActiveSpan(name: string, ...args: any[]) {
      const fn = args[args.length - 1] as (s: unknown) => unknown;
      const opts = args.length >= 2 && typeof args[0] === 'object' ? args[0] : {};
      const span = tracer.startSpan(name, opts, undefined, true);
      const attrs = (opts.attributes ?? {}) as Attrs;
      const type = attrs['next.span_type'];
      const route = typeof attrs['next.route'] === 'string' ? nextRoute(attrs['next.route'] as string) : null;
      if (type === 'AppRender.getBodyResult' || type === 'Render.renderDocument') {
        // Rendering a page: a step of the request, with the queries and fetches it runs inside it. Outside a request
        // it is a page regenerated in the background (ISR): a job of its own.
        const cur = adapter.current();
        // A prerender once the response is on its way is the page regenerated after a stale one was served: not this
        // request's work, even while the request is still open.
        const after = /^prerender/.test(name) && !!cur?.response?.headersSent;
        if (cur && !cur.finished && !after) return adapter.run('render', 'function', () => fn(span), { framework: 'nextjs', ...(route ? { route } : {}) });
        if (route && /^prerender/.test(name)) return adapter.job(`revalidate ${route}`, () => fn(span), 'nextjs');
      }
      if ((type === 'Render.getServerSideProps' || type === 'Render.getStaticProps') && adapter.current() && !adapter.current()!.finished) {
        return adapter.run(type === 'Render.getServerSideProps' ? 'getServerSideProps' : 'getStaticProps', 'function', () => fn(span), { framework: 'nextjs' });
      }
      return fn(span);
    },
  };
  api.trace = { getTracer: () => tracer, getDelegateTracer: () => tracer };
  return true;
}

// ---------------------------------------------------------------- the two exports of instrumentation.ts

// ---------------------------------------------------------------- unstable_cache and 'use cache' (0.32.4)
// Next.js starts no span for either, so their lookups are read where Next.js reads the cache: unstable_cache through
// the server's IncrementalCache, 'use cache' through the cache handlers it registers on a global symbol.

const kPatched = Symbol.for('obzerver.next.patched');

/** An unstable_cache lookup by its function: Next.js labels it `unstable_cache <route> <function name>`, but a
 *  production build often minifies the name away, leaving the cache key (a hash of the function and its arguments,
 *  so one per argument). Then its tags (`unstable_cache [products]`), else the route it ran in. Null for anything else
 *  (fetches read the same cache). */
export function unstableCacheName(ctx: { fetchUrl?: unknown; tags?: unknown } | undefined): string | null {
  const label = ctx?.fetchUrl;
  if (typeof label !== 'string' || !label.startsWith('unstable_cache')) return null;
  const parts = label.trim().split(/\s+/).slice(1);
  const last = parts.at(-1) ?? '';
  if (last && !last.startsWith('/') && !/^[0-9a-f]{16,}$/i.test(last)) return `unstable_cache ${last}`;
  const tags = Array.isArray(ctx?.tags) ? (ctx!.tags as unknown[]).filter((t): t is string => typeof t === 'string' && !t.startsWith('_N_T_')) : [];
  if (tags.length) return `unstable_cache [${tags.join(', ')}]`;
  const route = parts.find((x) => x.startsWith('/'));
  return route ? `unstable_cache in ${route}` : 'unstable_cache';
}

/** The names of a file's 'use cache' functions, in the order they appear: the compiler numbers them that way
 *  ($$RSC_SERVER_CACHE_0, _1…). From the source, when it is on disk; a build deployed without it gets none. */
export function useCacheFunctionNames(source: string): string[] {
  const directive = /(['"])use cache(?::\s*[\w-]+)?\1/g;
  const names: string[] = [];
  let m: RegExpExecArray | null;
  const firstStatement = source.replace(/^(\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*/, '');
  if (/^(['"])use cache(?::\s*[\w-]+)?\1/.test(firstStatement)) {
    // The whole file: each exported async function.
    for (const e of source.matchAll(/export\s+(?:default\s+)?async\s+function\s+(\w+)|export\s+const\s+(\w+)\s*=\s*async\b/g)) names.push(e[1] ?? e[2]);
    return names;
  }
  while ((m = directive.exec(source))) {
    const before = source.slice(Math.max(0, m.index - 400), m.index);
    const fn = [...before.matchAll(/function\s+(\w+)\s*\(|(?:const|let|var)\s+(\w+)\s*=\s*async\b|(\w+)\s*\([^()]*\)\s*(?::[^{]*)?\{\s*$/g)].at(-1);
    names.push(fn ? (fn[1] ?? fn[2] ?? fn[3]) : `#${names.length + 1}`);
  }
  return names;
}

const sourceNames = new Map<string, string[] | null>();
function namesInFile(file: string): string[] | null {
  if (sourceNames.has(file)) return sourceNames.get(file)!;
  let found: string[] | null = null;
  // The manifest's paths are from Turbopack's root, which can sit above the app (a monorepo).
  for (let dir = process.cwd(), i = 0; i < 5 && !found; i++, dir = path.dirname(dir)) {
    try { found = useCacheFunctionNames(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { /* not here */ }
  }
  sourceNames.set(file, found);
  return found;
}

/** A 'use cache' key starts with the function's id (React's encoding of [id, args, …]). The build's server-reference
 *  manifest lists it as `$$RSC_SERVER_CACHE_<n>` of its file: `'use cache' getFeatured`, or `'use cache' lib/data.ts #1`
 *  when the source isn't there to name it. */
export function useCacheName(key: unknown, refs: Map<string, ActionInfo & { cacheIndex?: number }> = actions()): string {
  const id = typeof key === 'string' ? /^\["([0-9a-f]{8,})"/i.exec(key)?.[1] : undefined;
  const ref = id ? refs.get(id) : undefined;
  if (!ref) return id ? `'use cache' (${id.slice(0, 8)})` : "'use cache'";
  if (ref.cacheIndex == null) return `'use cache' ${ref.name}`;
  const name = namesInFile(ref.file)?.[ref.cacheIndex];
  return `'use cache' ${name && !name.startsWith('#') ? name : `${ref.file} #${ref.cacheIndex + 1}`}`;
}

/** A lookup that hit or missed, as the data cache's are, inside whatever step is current (the render). */
async function lookup<T>(name: string | null, read: () => Promise<T>, hit: (entry: T) => boolean): Promise<T> {
  const trace = name ? adapter.current() : null;
  const step = trace && !trace.finished ? adapter.step('Next.js data cache', 'db', { system: CACHE_SYSTEM }) : null;
  let entry: T;
  try { entry = await read(); } catch (e) { step?.drop(); throw e; }
  if (step) { step.set({ statement: name, hit: hit(entry) }); step.finish(); }
  return entry;
}

function patchIncrementalCache(): void {
  let proto: { get?: (key: string, ctx?: { fetchUrl?: string }) => Promise<unknown> } & Record<symbol, unknown> | undefined;
  try {
    const req = createRequire(path.join(process.cwd(), 'package.json'));
    proto = (req('next/dist/server/lib/incremental-cache/index.js') as { IncrementalCache?: { prototype: typeof proto } }).IncrementalCache?.prototype;
  } catch { return; }
  if (!proto || typeof proto.get !== 'function' || proto[kPatched]) return;
  const get = proto.get;
  proto.get = function (this: unknown, key: string, ctx?: { fetchUrl?: string; tags?: string[] }) {
    const name = unstableCacheName(ctx);
    if (!name) return get.call(this, key, ctx);
    // A stale entry is served (and refreshed after), as a STALE page is: a hit.
    return lookup(name, () => get.call(this, key, ctx), (e) => (e as { value?: unknown } | null)?.value != null);
  };
  proto[kPatched] = true;
}

interface CacheHandler { get?: (key: unknown, tags?: unknown) => Promise<unknown> }
interface UseCacheEntry { timestamp?: number; expire?: number }

/** The 'use cache' handlers Next.js registered (default, remote, custom ones): their lookups. Called again on each
 *  request, since Next.js registers them after instrumentation runs; a handler is wrapped once. */
export function patchCacheHandlers(map: unknown = (globalThis as Record<symbol, unknown>)[Symbol.for('@next/cache-handlers-map')]): void {
  if (!(map instanceof Map)) return;
  for (const h of map.values() as Iterable<CacheHandler & Record<symbol, unknown>>) {
    if (!h || typeof h.get !== 'function' || h[kPatched]) continue;
    const get = h.get;
    h.get = function (this: unknown, key: unknown, tags?: unknown) {
      return lookup(useCacheName(key), () => get.call(this, key, tags), (e) => {
        const entry = e as UseCacheEntry | undefined;
        if (!entry) return false;
        // Past its expire time Next.js runs the function again: a miss. Stale but not expired is served: a hit.
        return !(entry.timestamp && entry.expire && Date.now() > entry.timestamp + entry.expire * 1000);
      });
    };
    h[kPatched] = true;
  }
}

/** `export { register } from '@obzerver/next'` in instrumentation.ts: starts the SDK in the Node.js runtime. */
export function register(options: ObzerverOptions = {}): void {
  if (!isNode()) return;
  // Server stack traces through the source maps Next.js emits (withObzerver turns them on).
  try { process.setSourceMapsEnabled?.(true); } catch { /* older Node */ }
  // Next.js's own files aren't requests of the app: static chunks, images it optimizes, the favicon.
  const ignore = [/^\/_next\/(static|image|webpack-hmr)\b/, '/favicon.ico', /^\/__nextjs_/];
  if (!adapter.init({ ...options, http: { ...(options.http ?? {}), ignore: [...(options.http?.ignore ?? []), ...ignore] } })) return;
  let version = '';
  try { version = createRequire(path.join(process.cwd(), 'package.json'))('next/package.json').version as string; } catch { /* not found from here */ }
  adapter.framework(version ? `nextjs@${version}` : 'nextjs');
  adapter.onRequestName(nameAction);
  adapter.onRequestName(markPageCache);
  installTracer();
  patchIncrementalCache();
  patchCacheHandlers();
}

interface NextRequestInfo { path?: string; method?: string; headers?: Record<string, string | string[] | undefined> }
interface NextErrorContext { routerKind?: string; routePath?: string; routeType?: string; renderSource?: string; revalidateReason?: string }

/** `export { onRequestError } from '@obzerver/next'`: errors Next.js caught while rendering, routing or in actions. */
export function onRequestError(err: unknown, _request: NextRequestInfo, context: NextErrorContext = {}): void {
  if (!isNode()) return;
  const trace = adapter.current();
  if (context.routePath && trace && !trace.route) trace.route = nextRoute(context.routePath);
  adapter.error(err, trace);
}

// ---------------------------------------------------------------- next.config

type NextConfig = Record<string, any>;
type NextConfigFn = (phase: string, ctx: { defaultConfig: NextConfig }) => NextConfig | Promise<NextConfig>;

const tune = (c: NextConfig = {}): NextConfig => {
  // 0.32.7: @trpc/server too, so its procedures are named: bundled, its copy would be out of the SDK's reach.
  const external = new Set<string>([...(c.serverExternalPackages ?? []), '@obzerver/node', '@obzerver/next', '@obzerver/plugin-llm', '@trpc/server']);
  return {
    ...c,
    // The SDK patches modules as Node loads them: it must be loaded by Node, not bundled into the server build.
    serverExternalPackages: [...external],
    // Server stack traces that point at your source files.
    experimental: { ...(c.experimental ?? {}), serverSourceMaps: c.experimental?.serverSourceMaps ?? true },
  };
};

/** Wrap next.config: keeps the SDK out of the server bundle and turns on server source maps. */
export function withObzerver(config: NextConfig | NextConfigFn = {}): NextConfig | NextConfigFn {
  if (typeof config === 'function') return async (phase, ctx) => tune(await config(phase, ctx));
  return tune(config);
}
