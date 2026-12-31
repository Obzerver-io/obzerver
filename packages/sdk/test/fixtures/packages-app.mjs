// Before anything else, as `npx @obzerver/node init` writes it: what is below is resolved before the SDK runs.
import './sdk-line.mjs';
import 'early-lib';
// An app with packages of every kind, in a folder of its own: argv = collector, how it ends.
import { createRequire } from 'node:module';
const mode = process.argv[3];
const require = createRequire(import.meta.url);
require('old-lib');                 // CommonJS, which loads deep-lib of its own
await import('esm-lib');            // an ES module, which imports esm-dep
require('secret-lib'); require('@acme/ui');
if (mode !== 'exit') {               // otherwise it ends by itself, as a script does
  setTimeout(() => { require('late-lib'); }, 6500);
  setTimeout(() => process.exit(0), mode === 'off' ? 6500 : 9000);
}
