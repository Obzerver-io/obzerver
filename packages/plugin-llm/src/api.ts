// What the LLM plugin uses from the SDK, in one place. Here it imports from '@obzerver/node'; inside @obzerver/node the
// same file points at the SDK's own modules. capture.ts and plugin.ts are identical in both (a test checks it), so a
// fix lands in both until the built-in copy is removed in 0.25.
export type { ObzerverPlugin, PluginApi, PluginSpan, Redactor } from '@obzerver/node';
