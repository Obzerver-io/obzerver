// Projects: each project is its own SQLite file, so telemetry, alerts, SLOs, issues, status pages,
// integrations, ingest keys and the MCP token can never leak between projects, and deleting a
// project deletes a file.
//
// The main database file is the "default" project and also holds the registry (the projects table).
// Other projects live next to it in projects/<slug>.db. Code that takes a `Db` keeps working unchanged:
// the server hands it a scoped Db that resolves to the current request's project (AsyncLocalStorage).
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Db, bootstrap, getSetting } from './db.js';

export interface Project { slug: string; name: string; created: number; isDefault: boolean }

export const DEFAULT_PROJECT = 'default';
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export class ProjectError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function slugify(name: string): string {
  return name.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
}

interface Store { slug: string; db: Db }
const als = new AsyncLocalStorage<Store>();

/** The project of the current request or background pass (null outside one). */
export function currentProjectSlug(): string {
  return als.getStore()?.slug ?? DEFAULT_PROJECT;
}

/** Append ?project=<slug> to a dashboard URL when the current project is not the default one. */
export function withProject(url: string): string {
  const slug = currentProjectSlug();
  if (slug === DEFAULT_PROJECT) return url;
  return `${url}${url.includes('?') ? '&' : '?'}project=${encodeURIComponent(slug)}`;
}

export class Projects {
  readonly root: Db;
  private readonly dir: string | null;
  private readonly open = new Map<string, Db>();
  private keyCache: Map<string, string> | null = null;
  private readonly defaultKey: string | null;

  constructor(rootFile: string, opts: { defaultKey?: string | null } = {}) {
    this.root = new Db(rootFile);
    this.dir = rootFile === ':memory:' ? null : path.join(path.dirname(path.resolve(rootFile)), 'projects');
    this.defaultKey = opts.defaultKey ?? null;
    this.root.exec(`CREATE TABLE IF NOT EXISTS projects (slug TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL)`);
    if (!this.root.get('SELECT 1 FROM projects WHERE slug = ?', DEFAULT_PROJECT)) {
      this.root.run('INSERT INTO projects(slug, name, created) VALUES(?, ?, ?)', DEFAULT_PROJECT, 'Default', Date.now());
    }
    bootstrap(this.root, { defaultKey: this.defaultKey });
    this.open.set(DEFAULT_PROJECT, this.root);
  }

  /** A Db that resolves to the current project on every call. Hand this to code written for one database. */
  scoped(): Db {
    return new Proxy({} as Db, {
      get: (_t, prop) => {
        const d = als.getStore()?.db ?? this.root;
        const v = (d as unknown as Record<string | symbol, unknown>)[prop];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v;
      },
    });
  }

  /** Run fn with `slug` as the current project. */
  run<T>(slug: string, fn: () => T): T {
    return als.run({ slug, db: this.db(slug) }, fn);
  }

  list(): Project[] {
    return this.root.all<{ slug: string; name: string; created: number }>('SELECT slug, name, created FROM projects ORDER BY slug != ?, created', DEFAULT_PROJECT)
      .map((p) => ({ ...p, isDefault: p.slug === DEFAULT_PROJECT }));
  }

  has(slug: string): boolean {
    return !!this.root.get('SELECT 1 FROM projects WHERE slug = ?', slug);
  }

  get(slug: string): Project | null {
    return this.list().find((p) => p.slug === slug) ?? null;
  }

  /** The project's database, opened on first use. */
  db(slug: string): Db {
    const hit = this.open.get(slug);
    if (hit) return hit;
    if (!this.has(slug)) throw new ProjectError(`Unknown project "${slug}"`, 404);
    const d = new Db(this.dir ? path.join(this.dir, `${slug}.db`) : ':memory:');
    bootstrap(d);
    this.open.set(slug, d);
    return d;
  }

  create(name: string, slugWanted?: string): Project {
    const clean = String(name || '').trim();
    if (!clean) throw new ProjectError('Give the project a name');
    if (clean.length > 60) throw new ProjectError('Keep the name under 60 characters');
    let slug = slugWanted ? String(slugWanted).trim().toLowerCase() : slugify(clean);
    if (!SLUG.test(slug)) throw new ProjectError('Slug may use a-z, 0-9 and dashes (up to 40 characters)');
    if (slugWanted && this.has(slug)) throw new ProjectError(`A project with slug "${slug}" already exists`, 409);
    for (let i = 2; this.has(slug); i++) slug = `${slugify(clean).slice(0, 36)}-${i}`;
    const created = Date.now();
    this.root.run('INSERT INTO projects(slug, name, created) VALUES(?, ?, ?)', slug, clean, created);
    this.db(slug);
    this.keyCache = null;
    return { slug, name: clean, created, isDefault: false };
  }

  rename(slug: string, name: string): Project {
    const clean = String(name || '').trim();
    if (!clean) throw new ProjectError('Give the project a name');
    if (!this.has(slug)) throw new ProjectError(`Unknown project "${slug}"`, 404);
    this.root.run('UPDATE projects SET name = ? WHERE slug = ?', clean.slice(0, 60), slug);
    return this.get(slug)!;
  }

  /** Delete a project and its data file. The default project cannot be deleted. */
  remove(slug: string): void {
    if (slug === DEFAULT_PROJECT) throw new ProjectError('The default project cannot be deleted');
    if (!this.has(slug)) throw new ProjectError(`Unknown project "${slug}"`, 404);
    const d = this.open.get(slug);
    if (d) { d.close(); this.open.delete(slug); }
    this.root.run('DELETE FROM projects WHERE slug = ?', slug);
    if (this.dir) for (const ext of ['', '-wal', '-shm']) fs.rmSync(path.join(this.dir, `${slug}.db${ext}`), { force: true });
    this.keyCache = null;
  }

  /** Ingest keys and MCP tokens changed: rebuild the lookup on next use. */
  invalidate(): void { this.keyCache = null; }

  /** Which project an ingest key belongs to (revoked keys never match). */
  byIngestKey(key: string): string | null {
    if (!key) return null;
    if (!this.keyCache) {
      const m = new Map<string, string>();
      for (const p of this.list()) {
        for (const r of this.db(p.slug).all<{ key: string }>('SELECT key FROM keys WHERE revoked = 0')) m.set(r.key, p.slug);
      }
      this.keyCache = m;
    }
    return this.keyCache.get(key) ?? null;
  }

  /** Which project an MCP token belongs to, compared in constant time. */
  byMcpToken(token: string): string | null {
    if (!token) return null;
    const given = Buffer.from(token);
    for (const p of this.list()) {
      const expected = Buffer.from(getSetting(this.db(p.slug), 'mcp_token') || '');
      if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) return p.slug;
    }
    return null;
  }

  /** Run fn once per project (background passes). */
  async each(fn: (slug: string) => unknown, onError?: (slug: string, e: Error) => void): Promise<void> {
    for (const p of this.list()) {
      try { await this.run(p.slug, () => fn(p.slug)); } catch (e) { onError?.(p.slug, e as Error); }
    }
  }

  close(): void {
    for (const d of this.open.values()) { try { d.close(); } catch { /* already closed */ } }
    this.open.clear();
  }
}
