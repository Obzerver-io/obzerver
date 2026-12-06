// The browser demo can't open a TCP connection to a SQL Server: connecting fails with a clear message. (The demo's
// SQL Server is seeded data, which the collector never connects to.)
export class Connection {
  constructor(_config: unknown) {}
  connect(cb: (err?: Error) => void): void { cb(new Error('Connecting to SQL Server is not available in the demo')); }
  on(): this { return this; }
  close(): void {}
  execSqlBatch(): void {}
}
export class Request {
  constructor(_sql: string, _cb: (err?: Error) => void) {}
  on(): this { return this; }
}
