// Loaded before the app with `node --import ./instrument.ts server.ts`, so the SDK
// is running before express, pg and ioredis are imported.
import { init } from '@obzerver/node';
import type { Request } from 'express';

init({
  serviceId: process.env.OBZERVER_SERVICE || 'shop-api',
  serviceVersion: process.env.OBZERVER_VERSION || '1.5.0',
  tracesSampleRate: 1,
  http: {
    ignore: ['/health'],
    getUserId: (req: Request & { user?: { id: string } }) => req.user?.id,
    capture: { body: { maxBytes: 2048 }, slowerThanMs: 800 },
  },
});
