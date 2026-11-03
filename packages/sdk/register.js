'use strict';
// Zero-config entry: `node -r @tracebeam/node/register app.js`
// or `node --import @tracebeam/node/register app.mjs`, or import it first.
// Configure with TRACEBEAM_KEY, TRACEBEAM_ENDPOINT, TRACEBEAM_SERVICE, TRACEBEAM_VERSION.
require('./src/index.js').init();
