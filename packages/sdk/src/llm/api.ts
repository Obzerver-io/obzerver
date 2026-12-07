// What the LLM plugin uses from the SDK, in one place. Inside @obzerver/node this points at the SDK's own modules;
// in @obzerver/plugin-llm the same file imports from '@obzerver/node'. capture.ts and plugin.ts are identical in
// both (a test checks it), so a fix lands in both until the built-in copy is removed in 0.25.
export type { ObzerverPlugin, PluginApi, PluginSpan } from '../plugins';
export type { Redactor } from '../redact';
