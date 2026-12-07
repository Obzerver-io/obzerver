// Features (0.24.0): parts of Obzerver that not every project uses: SQL Server and LLM calls. What the rest of the
// server needs to know about each without loading it (the tables retention trims, and whether a project uses it, so
// the dashboard shows it only then). Their routes and MCP tools live next to this file; their data code in
// mssql*.ts and llm.ts.
import type { Db } from '../db.js';

export interface FeatureFacts {
  id: 'llm' | 'sqlserver';
  title: string;
  /** Tables with a `ts` column, trimmed with the raw retention. */
  tables: string[];
  /** The project uses it: shown in the sidebar, Settings, Usage... */
  uses(db: Db): boolean;
}

export const CATALOG = {
  llm: {
    id: 'llm', title: 'LLM calls', tables: ['llm_calls'],
    // Its first call, or an LLM alert rule or SLO set up ahead.
    uses: (db) => !!db.get<{ x: number }>("SELECT (EXISTS(SELECT 1 FROM llm_calls) OR EXISTS(SELECT 1 FROM slos WHERE kind = 'llm') OR EXISTS(SELECT 1 FROM alert_rules WHERE type LIKE 'llm_%')) x")!.x,
  },
  sqlserver: {
    id: 'sqlserver', title: 'SQL Server', tables: ['mssql_waits', 'mssql_deadlocks'],
    uses: (db) => !!db.get<{ x: number }>('SELECT EXISTS(SELECT 1 FROM mssql_servers) x')!.x,
  },
} satisfies Record<FeatureFacts['id'], FeatureFacts>;

export const FEATURE_FACTS: FeatureFacts[] = Object.values(CATALOG);

/** What a project uses, for /api/meta. */
export const usesOf = (db: Db): Record<FeatureFacts['id'], boolean> =>
  Object.fromEntries(FEATURE_FACTS.map((f) => [f.id, f.uses(db)])) as Record<FeatureFacts['id'], boolean>;
