// Zero-config entry:
//   import '@obzerver/node/register';      (first line of your entry file; npx @obzerver/node init adds it)
//   node -r @obzerver/node/register app.js
//   node --import @obzerver/node/register app.ts
// Configure with OBZERVER_KEY, OBZERVER_ENDPOINT, OBZERVER_SERVICE, OBZERVER_VERSION: from the environment, or from
// a .env file in the working directory for any of them the environment doesn't set. Only OBZERVER_* is read from it.
import obzerver from './index';
import { loadObzerverEnv } from './register-env';

loadObzerverEnv();
obzerver.init();
