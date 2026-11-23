// The demo has one project, so the "current project" doesn't need to follow async calls: the last store wins.
export class AsyncLocalStorage<T> {
  private store: T | undefined;
  getStore(): T | undefined { return this.store; }
  run<R>(store: T, fn: () => R): R { this.store = store; return fn(); }
  enterWith(store: T): void { this.store = store; }
}
export default { AsyncLocalStorage };
