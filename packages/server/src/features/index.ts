// The features, registered in one place: their routes (server.ts), MCP tools (mcp.ts) and after-ingest hooks.
// 0.28.1: Obzerver Plus adds its own (addFeatures), before the server registers routes.
import { llm } from './llm.js';
import type { ServerFeature } from './types.js';

// SQL Server's collector moved to Obzerver Plus in 0.28.1.
export const FEATURES: ServerFeature[] = [llm];
export function addFeatures(list: ServerFeature[]): ServerFeature[] {
  // Once per process (several servers in one process, as in tests, share them); each server gets them all.
  for (const f of list) if (!FEATURES.some((x) => x.id === f.id)) FEATURES.push(f);
  return list.map((f) => FEATURES.find((x) => x.id === f.id)!);
}
export type { ServerFeature, FeatureContext } from './types.js';
