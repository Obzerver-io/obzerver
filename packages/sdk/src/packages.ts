// 0.33.2: which packages, in which versions, this process has really loaded, so the server can say which of them have
// known vulnerabilities. Not the lockfile: what runs, with the package that loaded it.
//
// Nothing is added to a require() or a request. Packages loaded with require() are read from Node's own module cache, off
// the hot path. ES modules aren't in it: those the app imported before the SDK started (an import line at the top of a file
// resolves everything below it first) are asked of V8 once, at that moment, before any traffic; later ones are noted as
// they resolve (Node 22.15+). Names and versions only, and
// not of packages marked private or published to a registry of your own.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { WirePackages } from './protocol';

const MARK = `${path.sep}node_modules${path.sep}`;
const MAX = 3000;
/** Sent again this often though nothing changed, for a server that lost it. */
const RESEND_MS = 3600_000;
/** Looks for packages loaded since the last look. */
const LOOK_MS = 60_000;

/** The folder of the package a file belongs to (…/node_modules/@scope/name), or null for the app's own files. */
export function packageRoot(file: string): string | null {
  const at = file.lastIndexOf(MARK);
  if (at < 0) return null;
  const start = at + MARK.length;
  let end = file.indexOf(path.sep, start);
  if (end > 0 && file[start] === '@') end = file.indexOf(path.sep, end + 1);
  return end < 0 || file[start] === '.' ? null : file.slice(0, end);
}

interface Pkg { name: string; version: string }
const dependencies = (json: string): string[] => { try { const p = JSON.parse(json) as { dependencies?: object; optionalDependencies?: object; peerDependencies?: object }; return Object.keys({ ...p.dependencies, ...p.optionalDependencies, ...p.peerDependencies }); } catch { return []; } };

/** URLs of the ES modules loaded so far. Quick at startup, when there are few scripts; not meant for a running app. */
export function loadedModuleUrls(): string[] {
  const urls: string[] = [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Session } = require('node:inspector') as typeof import('node:inspector');
    const s = new Session();
    s.connect();
    try {
      s.on('Debugger.scriptParsed', (m) => { if (m.params.url.startsWith('file:') && m.params.url.includes('/node_modules/')) urls.push(m.params.url); });
      s.post('Debugger.enable');
      s.post('Debugger.disable');
    } finally { s.disconnect(); }
  } catch { /* no inspector here (Bun, --permission): only later imports show */ }
  return urls;
}

/** Name and version from a package.json, or null for one that isn't from the public registry. */
export function publicPackage(json: string): Pkg | null {
  try {
    const p = JSON.parse(json) as { name?: unknown; version?: unknown; private?: unknown; publishConfig?: { registry?: unknown; access?: unknown } };
    if (typeof p.name !== 'string' || typeof p.version !== 'string' || !p.name || !p.version || p.private === true) return null;
    const registry = p.publishConfig?.registry;
    if (p.publishConfig?.access === 'restricted' || (typeof registry === 'string' && !/^https?:\/\/registry\.(npmjs\.org|yarnpkg\.com)\/?$/.test(registry))) return null;
    return { name: p.name.slice(0, 214), version: p.version.slice(0, 100) };
  } catch { return null; }
}

export class PackageReporter {
  /** Package folder → the folder of the package that loaded it first ('' when the app did, null when Node doesn't say). */
  private readonly found = new Map<string, string | null>();
  private readonly needs = new Map<string, Set<string>>();
  private readonly read = new Map<string, Pkg | null>();
  private readonly fromImports = new Map<string, string | null>();
  private cacheSize = -1;
  private importCount = 0;
  private lastLook = 0;
  private lastSent = 0;
  private lastHash = '';
  private looking = false;
  /** Can this process see its imports of ES modules? */
  seesImports = false;

  constructor(private readonly started = Date.now(), private readonly appNeeds: ReadonlySet<string> = new Set()) {}

  /** At startup, for an app whose entry is an ES module: what it had imported before the SDK could watch. */
  importedBefore(urls = loadedModuleUrls()): void {
    for (const u of urls) { try { const root = packageRoot(fileURLToPath(u)); if (root && !this.fromImports.has(root)) this.fromImports.set(root, null); } catch { /* an odd URL */ } }
  }

  /** An import resolved to this URL, asked for by `parent`. */
  imported(url: string, parent?: string): void {
    if (!url.includes('/node_modules/') || !url.startsWith('file:')) return;
    try {
      const root = packageRoot(fileURLToPath(url));
      if (!root || this.fromImports.get(root) != null) return;
      const by = parent?.startsWith('file:') ? packageRoot(fileURLToPath(parent)) ?? '' : null;
      if (by !== root) this.fromImports.set(root, by);
    } catch { /* an odd URL */ }
  }

  /** Folders of packages loaded since the last look. */
  private look(): string[] {
    const fresh: string[] = [];
    const add = (root: string, by: string | null) => {
      if (this.found.size >= MAX) return;
      // A package in a script the SDK asked for, not the app, is still loaded: it counts.
      if (!this.found.has(root)) { this.found.set(root, by); fresh.push(root); }
    };
    const files = Object.keys(require.cache);
    if (files.length !== this.cacheSize) {
      this.cacheSize = files.length;
      for (const f of files) {
        const root = packageRoot(f);
        if (!root || this.found.has(root)) continue;
        const parent = (require.cache[f] as { parent?: { filename?: string | null } } | undefined)?.parent?.filename;
        // An import of a CommonJS package leaves no parent here; the import did.
        add(root, parent ? packageRoot(parent) ?? '' : this.fromImports.get(root) ?? null);
      }
    }
    if (this.fromImports.size !== this.importCount) {
      this.importCount = this.fromImports.size;
      for (const [root, by] of this.fromImports) add(root, by);
    }
    return fresh;
  }

  /** A loaded package that declares this one. */
  private whoNeeds(name: string): string | null {
    for (const [root, needs] of this.needs) if (needs.has(name)) return this.read.get(root)?.name ?? null;
    return null;
  }

  private take(root: string, json: string): void {
    this.read.set(root, publicPackage(json));
    const d = dependencies(json);
    if (d.length) this.needs.set(root, new Set(d));
  }

  private report(now: number): WirePackages | null {
    const list = new Map<string, [string, string, string]>();
    for (const [root, by] of this.found) {
      const p = this.read.get(root);
      if (!p) continue;
      const via = by ? this.read.get(by)?.name ?? path.basename(by) : by === '' || this.appNeeds.has(p.name) ? '' : this.whoNeeds(p.name) ?? '';
      const had = list.get(`${p.name}@${p.version}`);
      // Two copies of one version: what the app itself loads says more than what a dependency does.
      if (!had || (had[2] && !via)) list.set(`${p.name}@${p.version}`, [p.name, p.version, via]);
    }
    const sorted = [...list.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
    const hash = createHash('sha1').update(JSON.stringify(sorted)).digest('hex').slice(0, 16);
    if (hash === this.lastHash && now - this.lastSent < RESEND_MS) return null;
    this.lastHash = hash;
    this.lastSent = now;
    const bun = (process.versions as Record<string, string | undefined>).bun;
    return { ts: now, hash, node: process.versions.node, platform: process.platform, ...(bun ? { bun } : {}), ...(this.seesImports ? {} : { imports: false as const }), list: sorted };
  }

  /**
   * Called on every flush: looks at most once a minute, reading package.json files without blocking, and hands over a
   * report when there is something new to say. The first look waits until the app has had time to start.
   */
  tick(send: (r: WirePackages) => void, now = Date.now()): void {
    if (this.looking || now - this.started < 4000 || (this.lastLook && now - this.lastLook < LOOK_MS)) return;
    this.lastLook = now;
    this.looking = true;
    const fresh = this.look();
    void (async () => {
      for (const root of fresh) this.take(root, await fs.promises.readFile(path.join(root, 'package.json'), 'utf8').catch(() => ''));
      const r = this.report(now);
      if (r?.list.length) send(r);
    })().catch(() => {}).finally(() => { this.looking = false; });
  }

  /** At shutdown: a script or a job that ended before its first report. */
  last(send: (r: WirePackages) => void): void {
    if (this.lastSent || this.looking) return;
    for (const root of this.look()) {
      let json = '';
      try { json = fs.readFileSync(path.join(root, 'package.json'), 'utf8'); } catch { /* no package.json */ }
      this.take(root, json);
    }
    const r = this.report(Date.now());
    if (r?.list.length) send(r);
  }
}
