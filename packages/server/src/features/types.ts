import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Db } from '../db.js';
import type * as Q from '../queries.js';
import type { Tool } from '../mcp.js';
import type { Projects } from '../projects.js';
import type { CollectorManager, Connect as MssqlConnect } from '../mssqlcollector.js';
import type { FeatureFacts } from './catalog.js';
import type { IngestCounts } from '../ingest.js';

export type WQ = { Querystring: Q.WindowQuery & Record<string, string | undefined> };
export type IdParam = { Params: { id: string } };

/** What a feature gets from the server. `db` is the request's project. */
export interface FeatureContext {
  app: FastifyInstance;
  db: Db;
  projects: Projects;
  config: { llmBudgetCheckMs?: number; llmBillingUrls?: Partial<Record<'anthropic' | 'openai', string>> };
  read: <T = any>(module: any, fn: string, ...args: unknown[]) => Promise<T>;
  w: (q: Q.WindowQuery) => Q.Window;
  notFound: (reply: FastifyReply) => unknown;
  currentProjectSlug: () => string;
  /** Email `to` (commas) with a link to `path` in the dashboard when the public URL is known. */
  mail: (to: string, subject: string, text: string, path?: string) => Promise<unknown>;
  sqlserver: CollectorManager;
  mssqlConnect?: MssqlConnect;
}

export interface ServerFeature extends FeatureFacts {
  routes?(ctx: FeatureContext): void;
  tools?: Tool[];
  /** Work run in the background for every project (the server's listen()). */
  background?: Array<{ label: string; everyMs: number; firstAfterMs?: number; run(ctx: FeatureContext, slug: string): unknown }>;
  /** After a batch is stored for a project. */
  afterIngest?(ctx: FeatureContext, slug: string, counts: IngestCounts): void;
}
