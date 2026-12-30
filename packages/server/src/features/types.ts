import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Db } from '../db.js';
import type * as Q from '../queries.js';
import type { Tool } from '../mcp.js';
import type { Projects } from '../projects.js';
import type { FeatureFacts } from './catalog.js';
import type { IngestCounts } from '../ingest.js';
import type { Need } from '../permissions.js';
import type { VerificationChange } from '../issues.js';
import type { Activity } from '../activity.js';
import type { SecretColumn } from '../vault.js';

export type WQ = { Querystring: Q.WindowQuery & Record<string, string | undefined> };
export type IdParam = { Params: { id: string } };

/** What a feature gets from the server. `db` is the request's project. */
export interface FeatureContext {
  app: FastifyInstance;
  db: Db;
  projects: Projects;
  config: { ticketSyncMs: number; llmBudgetCheckMs?: number; llmBillingUrls?: Partial<Record<'anthropic' | 'openai', string>> };
  read: <T = any>(module: any, fn: string, ...args: unknown[]) => Promise<T>;
  w: (q: Q.WindowQuery) => Q.Window;
  notFound: (reply: FastifyReply) => unknown;
  currentProjectSlug: () => string;
  /** Email `to` (commas) with a link to `path` in the dashboard when the public URL is known. */
  mail: (to: string, subject: string, text: string, path?: string) => Promise<unknown>;
  /** 0.28.1: for Obzerver Plus's features. */
  log: (m: string) => void;
  /** Is the license valid right now (Plus features check it on every request and run). */
  isPlus: () => boolean;
  /** Who did what (0.28.2: Plus's audit log reads it, and records its own exports). */
  activity: Activity;
  /** The server-wide database (accounts, sign-in settings), not a project's. */
  root: Db;
  /** The options the server was started with (a feature reads its own, e.g. mssql). */
  options: Record<string, unknown>;
}

/** A read module of a Plus feature: its file, for the read worker, and how to import it inline (bundlers see this). */
export interface WorkerModule { path: string; load: () => Promise<Record<string, unknown>> }

export interface ServerFeature extends FeatureFacts {
  /** 0.28.1: part of Obzerver Plus: its routes answer 402 and its tools and background work stop without a valid license. */
  plus?: boolean;
  /** The permission each of its API routes needs (see permissions.ts), added before its routes are. */
  permissions?: Record<string, Need>;
  /** 0.33.0: columns of its own that hold credentials, encrypted with the rest (vault.ts). */
  secretColumns?: SecretColumn[];
  /** Modules its reads run in (the read worker, or inline): name → where. */
  workerModules?: Record<string, WorkerModule>;
  /** Sign-in additions (Obzerver Plus): see IdentityPlus in sso.ts. */
  identity?: unknown;
  /** Issue trackers (Obzerver Plus, 0.29.0: Jira, Azure DevOps): see TrackerPlus in trackers.ts. */
  trackers?: unknown;
  /** Started with the server's listen(), stopped on close. */
  start?(ctx: FeatureContext): void;
  stop?(ctx: FeatureContext): void | Promise<void>;
  /** Demo data, after the core seed (`obzerver --seed`, the live demo, screenshots). */
  seed?(db: Db, data: { now: number } & Record<string, unknown>): void;
  /** Demo data once the demo's last calls are in (e.g. bills made from them). */
  seedLate?(db: Db, now: number): void;
  routes?(ctx: FeatureContext): void;
  tools?: Tool[];
  /** Work run in the background for every project (the server's listen()). */
  background?: Array<{ label: string; everyMs: number | ((ctx: FeatureContext) => number); firstAfterMs?: number; run(ctx: FeatureContext, slug: string): unknown }>;
  /** An issue was marked resolved (0.28.1: Plus closes its ticket). `db` is the issue's project. */
  issueResolved?(ctx: FeatureContext, db: Db, issueId: number): Promise<void> | void;
  /** Fix verification reached a verdict on these issues (0.28.1: Plus reports it on their tickets). */
  verified?(ctx: FeatureContext, db: Db, changes: VerificationChange[]): Promise<void> | void;
  /** After a batch is stored for a project. */
  afterIngest?(ctx: FeatureContext, slug: string, counts: IngestCounts): void;
}
