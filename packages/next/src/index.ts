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
// Only the Node.js runtime is covered; on the Edge runtime these do nothing.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { adapter, type AdapterRequest } from '@obzerver/node/adapter';
import type { ObzerverOptions } from '@obzerver/node';

const isNode = () => !process.env.NEXT_RUNTIME || process.env.NEXT_RUNTIME === 'nodejs';

// ---------------------------------------------------------------- server actions

interface ActionInfo { name: string; file: string }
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

// ---------------------------------------------------------------- Next.js's own spans

const NEXT_API = Symbol.for('opentelemetry.js.api.1');
type Attrs = Record<string, unknown>;

/** Strip Next.js's file suffix: `/orders/[id]/page` → `/orders/[id]`, `/api/hello/route` → `/api/hello`. */
export const nextRoute = (r: string): string => r.replace(/\/(page|route)$/, '') || '/';

/** What a Next.js span tells about the request it runs in. Exported for tests. */
export function onNextSpan(trace: Pick<AdapterRequest, 'route'> | null, attrs: Attrs, name: string): void {
  if (!trace) return;
  const route = attrs['next.route'];
  if (typeof route === 'string' && route && !trace.route && !route.startsWith('/_')) trace.route = nextRoute(route);
  if (attrs['next.span_type'] === 'BaseServer.handleRequest' && !trace.route && / \//.test(name)) {
    const r = name.slice(name.indexOf(' ') + 1);
    if (!r.startsWith('/_')) trace.route = nextRoute(r);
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
    startSpan(name: string, opts: { attributes?: Attrs } = {}) {
      const attrs: Attrs = { ...(opts.attributes ?? {}) };
      let spanName = name;
      const trace = adapter.current();
      const id = (++n).toString(16).padStart(16, '0');
      const mw = attrs['next.span_type'] === 'Middleware.execute' ? adapter.step('middleware', 'middleware', { framework: 'nextjs' }) : null;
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
        end() { onNextSpan(trace, attrs, spanName); mw?.finish(); },
      };
      return span;
    },
    startActiveSpan(name: string, ...args: any[]) {
      const fn = args[args.length - 1] as (s: unknown) => unknown;
      const opts = args.length >= 2 && typeof args[0] === 'object' ? args[0] : {};
      return fn(tracer.startSpan(name, opts));
    },
  };
  api.trace = { getTracer: () => tracer, getDelegateTracer: () => tracer };
  return true;
}

// ---------------------------------------------------------------- the two exports of instrumentation.ts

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
  installTracer();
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
  const external = new Set<string>([...(c.serverExternalPackages ?? []), '@obzerver/node', '@obzerver/next', '@obzerver/plugin-llm']);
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
