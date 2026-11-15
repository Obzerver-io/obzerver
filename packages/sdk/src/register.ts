// Zero-config entry:
//   node -r @obzerver/node/register app.js
//   node --import @obzerver/node/register app.ts
// Configure with OBZERVER_KEY, OBZERVER_ENDPOINT, OBZERVER_SERVICE, OBZERVER_VERSION.
import obzerver from './index';

obzerver.init();
