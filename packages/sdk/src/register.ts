// Zero-config entry:
//   node -r @tracebeam/node/register app.js
//   node --import @tracebeam/node/register app.ts
// Configure with TRACEBEAM_KEY, TRACEBEAM_ENDPOINT, TRACEBEAM_SERVICE, TRACEBEAM_VERSION.
import tracebeam from './index';

tracebeam.init();
