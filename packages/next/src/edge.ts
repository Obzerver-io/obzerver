// @obzerver/next on the Edge runtime (0.32.0). Next.js compiles instrumentation.ts for the Edge runtime too
// (middleware can run there); this entry, picked by the package's "edge-light" condition, keeps the Node.js SDK out of
// that bundle. The Edge runtime isn't covered: these do nothing there.
export function register(): void { /* Node.js runtime only */ }
export function onRequestError(): void { /* Node.js runtime only */ }
export function withObzerver<T>(config: T): T { return config; }
