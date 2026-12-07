// The features, registered in one place: their routes (server.ts), MCP tools (mcp.ts) and after-ingest hooks.
import { llm } from './llm.js';
import { sqlserver } from './sqlserver.js';
import type { ServerFeature } from './types.js';

export const FEATURES: ServerFeature[] = [sqlserver, llm];
export type { ServerFeature, FeatureContext } from './types.js';
