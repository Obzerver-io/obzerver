// An MCP tool's input schema, shared by mcp.ts and the features' tools (kept apart so they don't import each other).
export interface ToolSchema { type: 'object'; required?: string[]; properties: Record<string, unknown> }
export const schema = (properties: Record<string, unknown>, required?: string[]): ToolSchema => ({ type: 'object', properties, ...(required ? { required } : {}) });
