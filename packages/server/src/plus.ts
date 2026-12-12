// 0.28.0: Obzerver Free and Obzerver Plus.
//
// Free is the whole loop for one team. Its limits live here: accounts, projects, SLOs and status pages per project,
// and how long the hourly history is kept. Plus is a separate, private package (@obzerver/plus) with a signed license
// file: when it's installed and the license checks out, it lifts these limits, and (from 0.28.1) brings the features
// that only exist there. Without the package, a license does nothing; without a license, the package does nothing.
//
// The package is found as `@obzerver/plus`, or at OBZERVER_PLUS_MODULE (a path, for development). The license is
// pasted in Settings → Plus, or given as OBZERVER_LICENSE (the text) or OBZERVER_LICENSE_FILE (a path).
import fs from 'node:fs';
import { getSetting, setSetting, type Db } from './db.js';

export interface PlanLimits {
  /** Accounts that can sign in (pending invites count too); null = no limit. */
  accounts: number | null;
  projects: number | null;
  slosPerProject: number | null;
  statusPagesPerProject: number | null;
  /** How long the hourly roll-ups (history and baselines) are kept, in days. */
  historyDays: number;
  /** "Powered by Obzerver" on public status pages. */
  statusBranding: boolean;
}

export const FREE_LIMITS: PlanLimits = { accounts: 10, projects: 3, slosPerProject: 1, statusPagesPerProject: 1, historyDays: 30, statusBranding: true };

export interface PlanInfo {
  tier: 'free' | 'plus';
  limits: PlanLimits;
  /** Who the license is for, and until when (ms; null = no end). */
  licensee?: string; email?: string; expires?: number | null; licenseId?: string;
  /** Why a license that was given doesn't count (expired, signed by someone else, no package…). */
  problem?: string;
  /** The package, when it's installed. */
  package?: { name: string; version: string } | null;
}

/** What @obzerver/plus exports (as `plus`). It checks the license itself: the free server only asks it. */
export interface PlusModule {
  name: string;
  version: string;
  activate(o: { license: string | null; now: number }): PlanInfo;
  /** 0.28.1: the features that live only in Plus (see features/types.ts). Loaded with the package, on whether or
   *  not the license is valid yet: they check it on every request and run, so adding a license needs no restart. */
  features?(): unknown[] | Promise<unknown[]>;
}

/** A limit of Free was reached: what it is, and what lifts it. */
export class LimitError extends Error {
  status = 402;
  constructor(public limit: keyof PlanLimits, message: string) { super(message); }
}

export async function loadPlusModule(env: NodeJS.ProcessEnv = process.env): Promise<PlusModule | null> {
  const spec = env.OBZERVER_PLUS_MODULE || '@obzerver/plus';
  try {
    const m = (await import(spec)) as { plus?: PlusModule; default?: { plus?: PlusModule } };
    const p = m.plus ?? m.default?.plus;
    return p && typeof p.activate === 'function' ? p : null;
  } catch { return null; }
}

const CACHE_MS = 60_000;

export class Plan {
  private cached: { at: number; info: PlanInfo } | null = null;
  constructor(private root: Db, private module: PlusModule | null, private env: NodeJS.ProcessEnv = process.env) {}

  /** The license text in force: Settings → Plus, else OBZERVER_LICENSE, else OBZERVER_LICENSE_FILE. */
  licenseText(): { text: string | null; from: 'settings' | 'env' | 'file' | null } {
    const set = getSetting(this.root, 'plus_license');
    if (set) return { text: set, from: 'settings' };
    if (this.env.OBZERVER_LICENSE) return { text: this.env.OBZERVER_LICENSE.trim(), from: 'env' };
    if (this.env.OBZERVER_LICENSE_FILE) {
      try { return { text: fs.readFileSync(this.env.OBZERVER_LICENSE_FILE, 'utf8').trim(), from: 'file' }; } catch { /* unreadable: like none */ }
    }
    return { text: null, from: null };
  }

  info(now = Date.now()): PlanInfo {
    if (this.cached && now - this.cached.at < CACHE_MS) return this.cached.info;
    const { text } = this.licenseText();
    let info: PlanInfo;
    if (!this.module) info = { tier: 'free', limits: FREE_LIMITS, package: null, problem: text ? 'A license is set, but Obzerver Plus (@obzerver/plus) is not installed next to the server.' : undefined };
    else {
      try {
        const got = this.module.activate({ license: text, now });
        info = got.tier === 'plus' ? { ...got, limits: { ...FREE_LIMITS, ...got.limits } } : { ...got, tier: 'free', limits: FREE_LIMITS };
      } catch (e) { info = { tier: 'free', limits: FREE_LIMITS, problem: `Obzerver Plus couldn't check the license: ${(e as Error).message}` }; }
      info.package = { name: this.module.name, version: this.module.version };
    }
    this.cached = { at: now, info };
    return info;
  }

  limits(now = Date.now()): PlanLimits { return this.info(now).limits; }
  /** The package's features (empty without the package). */
  async features(): Promise<unknown[]> { return this.module?.features ? await this.module.features() : []; }
  isPlus(now = Date.now()): boolean { return this.info(now).tier === 'plus'; }

  /** Stores a license from Settings → Plus, if the package accepts it. */
  install(text: string, now = Date.now()): PlanInfo {
    const t = text.trim();
    if (!t) throw new LimitError('accounts', 'Paste the license.');
    if (!this.module) throw new LimitError('accounts', 'Install Obzerver Plus (@obzerver/plus) next to the server first, then add the license.');
    const got = this.module.activate({ license: t, now });
    if (got.tier !== 'plus') throw new LimitError('accounts', got.problem ?? "That license isn't valid.");
    setSetting(this.root, 'plus_license', t);
    this.cached = null;
    return this.info(now);
  }
  /** Back to the license from the environment, if any, or Free. */
  remove(): void { setSetting(this.root, 'plus_license', ''); this.cached = null; }

  /** Throws a LimitError when `have` already reaches the limit. */
  check(limit: 'accounts' | 'projects' | 'slosPerProject' | 'statusPagesPerProject', have: number, now = Date.now()): void {
    const max = this.limits(now)[limit];
    if (max == null || have < max) return;
    const what = { accounts: `${max} accounts (pending invites count)`, projects: `${max} projects`, slosPerProject: `${max} SLO per project`, statusPagesPerProject: `${max} status page per project` }[limit];
    throw new LimitError(limit, `Obzerver Free has up to ${what}. Obzerver Plus lifts this: Settings → Plus.`);
  }
}
