// Plugins (0.24.0): optional capture that ships as its own package, so apps that don't need it don't install it.
// A plugin is `{ name, version, setup(api) }`. It sees the SDK only through PluginApi: the request it runs in, spans,
// the queue to the server, the secret masker, and hooks such as onFetch. The SDK's internals can change without
// breaking plugins, and a plugin can't reach past what the API gives it.
//
// Loading: `init({ plugins: [llm()] })`, or found on their own: every installed `@obzerver/plugin-*` package is loaded
// at start (`plugins: false` turns that off). One plugin per name; one given in `plugins` wins over a found one.
import type { Scrubber } from './scrub';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { als, Span } from './context';
import type { SpanKind, QueueKind, QueueItems } from './protocol';
import type { AgentHooks } from './agent-types';
import type { Redactor } from './redact';
import type { ResolvedOptions } from './options';

/** The request or job the code runs in (a sampled trace that is still open). */
export interface PluginTrace {
  traceId: string; name: string; userId: string | null; tenantId: string | null;
}

/** A span a plugin started. Set attrs, fail it if it failed, finish it when done. */
export interface PluginSpan {
  readonly id: string; name: string; attrs: Record<string, unknown>;
  fail(err?: unknown): void; finish(): void;
}

/** A fetch the app made: return a Promise<Response> to take it over (call `next()` to make the real call), or
 *  undefined to let the next hook (and then the SDK) have it. */
export interface FetchCall { url: URL; method: string; input: string | URL | Request; init: RequestInit | undefined; next(): Promise<Response> }
export type FetchHook = (call: FetchCall) => Promise<Response> | undefined;

export interface PluginApi {
  /** The SDK's version, e.g. "0.24.0". */
  readonly version: string;
  /** The app's folder (where its package.json is), to load what the app has installed. */
  readonly cwd: string;
  /** The SDK's options, as resolved (read-only). */
  readonly options: Readonly<ResolvedOptions>;
  /** The request or job the caller runs in, or null outside one. */
  current(): PluginTrace | null;
  /** Start a span under the current one; null outside a trace. 0.25.1: or under `parent` (a span this plugin started,
   *  still open), for frameworks that report their steps from callbacks rather than from inside the work. */
  startSpan(name: string, kind: SpanKind, attrs?: Record<string, unknown>, parent?: PluginSpan | null): PluginSpan | null;
  /** The span this plugin started that is current here (set by `within`), or null. */
  currentSpan(): PluginSpan | null;
  /** Run fn with `span` as the current span (what fn starts becomes its children). */
  within<T>(span: PluginSpan, fn: () => T): T;
  /** Queue a record for the server (batched, retried, spooled to disk like everything else). */
  send<K extends QueueKind>(kind: K, item: QueueItems[K]): void;
  /** Mask secrets in text; onFind gets each rule that matched. */
  readonly redactor: Redactor;
  /** 0.25.1: secrets masked and personal data taken out, per the app's `llm.scrub`; counts by kind in `found`. */
  readonly scrubber: Scrubber;
  /** Report secrets found where they don't belong (they show in Secret leaks). */
  reportSecrets: AgentHooks['reportSecrets'];
  /** See every fetch the app makes, first. */
  onFetch(hook: FetchHook): void;
  /**
   * 0.25.1: patch a package when the app loads it (require or import, now or later; once per loaded copy). `exports` is
   * the CommonJS exports; an ESM `import` of it (and, with `esm: 'prefix'`, of anything in the same package) is served
   * from that same CommonJS copy so one patch covers both (Node.js 22.15+ for imports).
   */
  onModule(name: string, patch: (exports: unknown, file: string | null) => void, opts?: { esm?: boolean | 'prefix' }): void;
  /** Logged only with debug on. */
  debug(...args: unknown[]): void;
  /** Always logged (sparingly: once per cause). */
  log(...args: unknown[]): void;
}

export interface ObzerverPlugin {
  /** Short and unique: "llm", "mssql". */
  name: string;
  version: string;
  setup(api: PluginApi): void;
}

/** What a plugin package exports: a plugin, or a function returning one (called with no options when found). */
type PluginModule = { default?: unknown; plugin?: unknown };

/** The fetch hooks, in the order plugins registered them. */
export const fetchHooks: FetchHook[] = [];

function wrapSpan(s: Span): PluginSpan {
  return {
    get id() { return s.id; },
    get name() { return s.name; }, set name(v: string) { s.name = v; },
    get attrs() { return s.attrs; }, set attrs(v: Record<string, unknown>) { s.attrs = v; },
    fail: (e) => { s.fail(e); },
    finish: () => { s.finish(); },
  };
}
const spans = new WeakMap<PluginSpan, Span>();
const wrapped = new WeakMap<Span, PluginSpan>();

/** 0.25.1: packages plugins patch when loaded (see PluginApi.onModule); the SDK's module hooks call these. */
export const moduleHooks = new Map<string, Array<{ esm: boolean | 'prefix'; patch: (exports: unknown, file: string | null) => void }>>();

export function apiFor(agent: AgentHooks & { log(...a: unknown[]): void; transport: { push<K extends QueueKind>(k: K, item: QueueItems[K]): void } | null }, version: string, plugin: string): PluginApi {
  return {
    version,
    cwd: agent.cwd,
    options: agent.options,
    current() {
      const st = als.getStore();
      if (!st || st.trace.finished) return null;
      return { traceId: st.trace.traceId, name: st.trace.name, userId: st.trace.userId, tenantId: st.trace.tenantId };
    },
    startSpan(name, kind, attrs, parent) {
      const p = parent ? spans.get(parent) : undefined;
      if (p) {
        if (!p.trace || p.trace.finished) return null;
        const s = new Span(p.trace, name, kind, p.id, attrs);
        const w = wrapSpan(s);
        spans.set(w, s); wrapped.set(s, w);
        return w;
      }
      const st = als.getStore();
      if (!st || st.trace.finished) return null;
      const s = new Span(st.trace, name, kind, st.span ? st.span.id : null, attrs);
      const w = wrapSpan(s);
      spans.set(w, s); wrapped.set(s, w);
      return w;
    },
    within(span, fn) {
      const st = als.getStore();
      const s = spans.get(span);
      return st && s ? als.run({ trace: st.trace, span: s }, fn) : fn();
    },
    send(kind, item) { try { agent.transport?.push(kind, item); } catch (e) { agent.debug(`plugin ${plugin}: send failed`, e); } },
    redactor: agent.redactor,
    // LLM conversations: the app's llm rules, counted for the Usage page (0.25.4).
    scrubber: {
      get pii() { return agent.scrubber?.pii ?? false; },
      text: (s, found, onRule) => { const k: Record<string, number> = {}; const out = agent.scrubber.text(s, k, onRule); agent.redacted.add('llm', k); if (found) for (const [x, n] of Object.entries(k)) found[x] = (found[x] ?? 0) + n; return out; },
      value: (v, found, onRule) => { const k: Record<string, number> = {}; const out = agent.scrubber.value(v, k, onRule); agent.redacted.add('llm', k); if (found) for (const [x, n] of Object.entries(k)) found[x] = (found[x] ?? 0) + n; return out; },
    },
    reportSecrets: (...a) => agent.reportSecrets(...a),
    currentSpan() {
      const s = als.getStore()?.span;
      return s ? wrapped.get(s) ?? null : null;
    },
    onFetch(hook) { fetchHooks.push(hook); },
    onModule(name, patch, opts) {
      const list = moduleHooks.get(name) ?? [];
      const done = new WeakSet<object>();
      list.push({ esm: opts?.esm ?? true, patch: (exp, file) => {
        if (!exp || (typeof exp !== 'object' && typeof exp !== 'function') || done.has(exp as object)) return;
        done.add(exp as object);
        try { patch(exp, file); } catch (e) { agent.debug(`plugin ${plugin}: patching ${name} failed`, e); }
      } });
      moduleHooks.set(name, list);
    },
    debug: (...a) => agent.debug(`[${plugin}]`, ...a),
    log: (...a) => agent.log(`[${plugin}]`, ...a),
  };
}

function asPlugin(x: unknown): ObzerverPlugin | null {
  const p = typeof x === 'function' ? (x as () => unknown)() : x;
  return p && typeof p === 'object' && typeof (p as ObzerverPlugin).name === 'string' && typeof (p as ObzerverPlugin).setup === 'function' ? p as ObzerverPlugin : null;
}

/** Installed `@obzerver/plugin-*` packages, looked up from the app's folder (and its parents, like require does). */
export function discover(cwd: string): Array<{ pkg: string; plugin: ObzerverPlugin }> {
  const found = new Map<string, ObzerverPlugin>();
  const req = createRequire(path.join(cwd, 'noop.js'));
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(dir, 'node_modules', '@obzerver')).filter((n) => n.startsWith('plugin-')); } catch { /* none here */ }
    for (const n of names) {
      const pkg = `@obzerver/${n}`;
      if (found.has(pkg)) continue;
      try {
        const mod = req(pkg) as PluginModule;
        const p = asPlugin(mod.default ?? mod.plugin ?? mod);
        if (p) found.set(pkg, p);
      } catch { /* not loadable: skipped, reported below with debug */ }
    }
    if (path.dirname(dir) === dir) break;
  }
  return [...found.entries()].map(([pkg, plugin]) => ({ pkg, plugin }));
}

/** The LLM SDKs @obzerver/plugin-llm records. */
const LLM_SDKS = ['openai', '@anthropic-ai/sdk', '@google/genai', 'ai'];

/**
 * 0.25.0: LLM capture moved out of @obzerver/node. If the app can load an LLM SDK but the plugin isn't installed, the
 * line to log once (null when there is nothing to say).
 */
export function llmHint(cwd: string): string | null {
  const req = createRequire(path.join(cwd, 'noop.js'));
  const has = LLM_SDKS.filter((m) => { try { req.resolve(`${m}/package.json`); return true; } catch { try { req.resolve(m); return true; } catch { return false; } } });
  if (!has.length) return null;
  return `found ${has.join(', ')} but not @obzerver/plugin-llm, so LLM calls aren't recorded. To record them: npm i @obzerver/plugin-llm`;
}

/** The minor line a version belongs to ("0.24.1" -> "0.24"): plugins are released with the SDK, in lockstep. */
const line = (v: string) => v.split('.').slice(0, 2).join('.');

export function loadPlugins(agent: Parameters<typeof apiFor>[0], version: string, given: ObzerverPlugin[] | false | undefined, cwd: string, find = true): ObzerverPlugin[] {
  const list: Array<{ plugin: ObzerverPlugin; from: string }> = [];
  for (const p of Array.isArray(given) ? given : []) { const x = asPlugin(p); if (x) list.push({ plugin: x, from: 'options' }); }
  if (given !== false && find) for (const d of discover(cwd)) list.push({ plugin: d.plugin, from: d.pkg });
  const loaded: ObzerverPlugin[] = [];
  for (const { plugin, from } of list) {
    if (loaded.some((p) => p.name === plugin.name)) continue;
    if (line(plugin.version) !== line(version)) agent.log(`plugin ${plugin.name} ${plugin.version} is for @obzerver/node ${line(plugin.version)}.x, this is ${version}: update both to the same version.`);
    try {
      plugin.setup(apiFor(agent, version, plugin.name));
      loaded.push(plugin);
      agent.debug(`plugin ${plugin.name} ${plugin.version} loaded (${from})`);
    } catch (e) { agent.log(`plugin ${plugin.name} failed to start: ${(e as Error)?.message ?? e}`); }
  }
  return loaded;
}
