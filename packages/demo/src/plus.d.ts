// Free demo: src/shims/noplus.ts; Plus demo: the Plus package's source (vite.config.ts).
declare module 'obzerver-demo-plus' {
  export const features: (() => Promise<unknown[]>) | null;
}
