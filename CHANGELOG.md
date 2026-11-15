# Changelog

Every release is tagged in git (`v1`, `v2`, …), and all packages in the repo share one version number.

## v2.0.0

**Project renamed from Tracebeam to Obzerver.** The rename covers packages (`@obzerver/node`, `@obzerver/server`), the CLI (`obzerver`), environment variables (`OBZERVER_*`, previously `TRACEBEAM_*`), the ingest header (`x-obzerver-key`), key prefixes (`obz_live_…`, `obz_mcp_…`) and the dashboard branding. Existing keys keep working because keys are stored values, not checked by prefix. Dashboard sessions are reset because the cookie name changed.

**All code is TypeScript.** The SDK, server, examples, scripts and tests are written in strict TypeScript. The dashboard already was.

### Changed
- **SDK (`@obzerver/node`)** is written in TypeScript and compiled to CommonJS in `dist/`, with generated type declarations. The hand-written `index.d.ts` is gone.
  - ESM and TypeScript apps can use named imports: `import { init, instrument, metrics } from '@obzerver/node'`.
  - The recommended setup for TypeScript apps is an `instrument.ts` file preloaded with `node --import ./instrument.ts server.ts`, or zero-code with `node --import @obzerver/node/register server.ts`.
  - The SDK ↔ collector wire format is published as types at `@obzerver/node/protocol`, and the server and demo seeder are typed against it.
- **Server (`@obzerver/server`)** is written in TypeScript (ESM, `NodeNext`) and compiled to `dist/`. The CLI entry is `dist/cli.js` (`obzerver` bin); a new `obzerver version` command prints the version.
  - A typed `Db` wrapper over `node:sqlite` replaces raw prepared-statement calls.
  - Fastify routes declare their params, querystrings and bodies.
- **Examples** are TypeScript and run directly on Node's built-in type stripping:
  - express-shop uses `instrument.ts` plus `server.ts`, with typed Express, pg and ioredis.
  - fastify-billing runs zero-code with `--import @obzerver/node/register`.
- **Scripts** (`demo.ts`, `traffic.ts`) and **tests** (`sdk.test.mts`, `server.test.ts`) are TypeScript.
- The root `tsconfig.json` type-checks everything Node runs directly, with `erasableSyntaxOnly`. `npm run typecheck` checks all four projects.
- The dashboard shows the running version in the sidebar. `/api/meta` and MCP `serverInfo` report it.
- The dashboard's setup snippets show TypeScript.
- The Node requirement is now **22.18+**, so `.ts` files run without flags.

### Fixed
- The release-verdict cache was shared across databases in one process, so two servers in the same process could return each other's verdicts. It is now per database.
- "Where time goes" on the overview showed `0s` for routes under half a second.

### Upgrading from v1
- Rename the environment variables `TRACEBEAM_*` to `OBZERVER_*`, and the package imports `@tracebeam/node` to `@obzerver/node`.
- The default database path moved from `.tracebeam/` to `.obzerver/`. To keep your data, move the folder or point `OBZERVER_DB` at the old file.
- Rebuild: `npm install && npm run build`. Packages now ship `dist/`, not `src/`.
- Server entry moved from `packages/server/bin/obzerver.js` to `packages/server/dist/cli.js`. `npm start` handles this.
- SDK usage from CommonJS (`require('@obzerver/node').init(...)`) is unchanged. The data format and the database schema are unchanged, so v1 databases open as-is.

## v1.0.0

The initial MVP: a JavaScript SDK for Express and Fastify; a collector with SQLite storage, alerts, issues and an MCP server; a React dashboard; two example services; demo seeding; and tests.
