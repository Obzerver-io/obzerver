import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withObzerver } from '@obzerver/next';
// The test copies @obzerver/node and @obzerver/next into this folder's node_modules, as installed packages; next and react come from
// the monorepo's node_modules, so Turbopack's root is the repo.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export default withObzerver({ turbopack: { root } });
