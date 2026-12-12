# SQL Server collector

![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) **The SQL Server collector is part of Obzerver Plus** (since 0.28.1: install `@obzerver/plus` and add a license, Settings → Plus). Free keeps the SQL Server queries from your traces. [Free vs Plus](plus.md).

The apps' traces show each query from the app's side: what it sent, how long it took. The collector shows the
server's side: **which session is holding up which, what it was running, and what SQL Server spends its time waiting
on**. It reads SQL Server's dynamic management views (DMVs) with a read-only login and never changes anything.

It is not a replacement for SSMS or a DBA's tools. It answers the questions an app team has during an incident (*why
is this request slow? who is it waiting on? which request left a transaction open?*) and ties every SQL Server
session to the request that sent its statement.

It covers blocking, wait stats (0.22.0) and deadlocks (0.22.2). Plans and plan regressions (Query Store), and resources
and anomaly detection on blocking and waits come in the next releases.

## Set it up

### 1. A read-only login

On the SQL Server, as an administrator:

```sql
CREATE LOGIN obzerver WITH PASSWORD = 'choose-a-strong-password', CHECK_POLICY = ON;
GRANT VIEW SERVER STATE TO obzerver;
-- SQL Server 2022 and later can grant less instead:
-- GRANT VIEW SERVER PERFORMANCE STATE TO obzerver;
```

That is all it needs: no database user, no access to any data. It connects to `master` (or the database you name)
and reads `sys.dm_exec_sessions`, `sys.dm_exec_requests`, `sys.dm_exec_connections`, `sys.dm_exec_sql_text`,
`sys.dm_os_wait_stats` and `sys.dm_os_sys_info`, and the deadlock reports of the built-in `system_health` session
(`sys.fn_xe_file_target_read_file`, or its ring buffer on Managed Instance). Its session runs with `SET LOCK_TIMEOUT 2000`,
`SET DEADLOCK_PRIORITY LOW` and `READ UNCOMMITTED`, so it can't become part of the blocking it watches.

If the login can change data (a sysadmin, `db_owner`, `db_datawriter`…), it still works, and the dashboard says so.

Supported: SQL Server 2016 and later (Windows, Linux, containers) and Azure SQL Managed Instance. Azure SQL Database
isn't yet (it doesn't have the server-level DMVs).

### 2. Add the server

In the dashboard: **SQL Server** in the sidebar, then **Add server**. Paste a connection string or fill in host,
port, login and password, **Test connection**, and save. Collection starts right away.

Or with an environment variable on the Obzerver server (for the default project; these show in the dashboard as
*from the environment* and can only be changed there):

```bash
OBZERVER_MSSQL='mssql://obzerver:password@sql01.internal:1433/master?trustServerCertificate=true&name=sql-prod-1'
# or the ADO.NET form .NET apps use
OBZERVER_MSSQL='Server=sql01.internal,1433;User Id=obzerver;Password=password;TrustServerCertificate=True'
# several servers: one per line, or separated by " | "
```

URL options: `encrypt` (default `true`), `trustServerCertificate` (default `false`; turn it on for self-signed
certificates, common on self-hosted and Docker servers), `name`, `interval` (seconds between blocking polls, default
15) and `waits` (seconds between wait-stats samples, default 60). A named instance (`host\INSTANCE`) needs its port.

The Obzerver server must reach SQL Server on its port. The password is stored in the project's database (like the
issue trackers' tokens) and never sent back to the browser.

## What you see

**Blocking now**: every head blocker and the sessions waiting on it, as a tree (a session can wait on a session that
waits on another). For each: its session ID, its statement (values taken out), the wait type and how long it has
waited, the database, client host, process ID and program, and the app and request it came from. A head blocker that
is **idle with a transaction open** (`sleeping`, `open_transaction_count > 0`) is the classic case: the request
finished, but nothing committed or rolled back, so its locks stayed. The view refreshes with every poll.

**Blocking history**: each *episode*, one head blocker holding others up, from when the first held-up request started
to the last poll that saw it: how long, how many sessions it held up (and how many at once), the longest wait, the
total time held up and the wait types. An episode is recorded once a blocked session has waited a second or more
(shorter blocking is normal and only shows live). Open one to see the chain at its worst and every session it held
up, each with its request.

**Wait stats**: what SQL Server waited on, as deltas between samples (the server's counters are cumulative), with idle
and background waits left out (the usual list, Paul Randal's). By kind: locks, disk I/O, CPU, memory, latches,
network (the app reading results slowly), parallelism. A wait's resource time goes to its kind; its signal time (the
resource was ready and the task waited for a CPU) goes to CPU. The chart is in *tasks waiting on average* (1 = one
task waiting the whole time). The table has each wait type with what it means, its share, average wait, the share
spent waiting for a CPU, and the change from the same length of time before. A restart or `DBCC SQLPERF(…, CLEAR)`
resets the counters: the collector notices and starts measuring again.

**Deadlocks** (0.22.2): SQL Server already records every deadlock in its built-in `system_health` session, so there is
nothing to set up, and deadlocks from before Obzerver was connected come in too (as far back as the server keeps
them, typically days). The collector reads new reports every 30 seconds to a minute. Deadlocks between the same
statements are one row, with how often and when last. Open one for:
- what it is and what usually fixes it: **opposite lock order** (two code paths taking the same locks in reverse),
  **read then update** in one transaction (shared locks converted), **a scan** (page or table locks: usually a missing
  index), **serializable range locks** (TransactionScope's default), or a **parallel query** deadlocking with itself.
  In this deadlock's own terms where it can: "session 92 locked Reports, then wanted Exports; session 95…";
- a graph of who held which lock and wanted which;
- each session: victim or not, its statement, the locks it held and wanted (on which table and index), its isolation
  level, how long it waited, and the request that ran it;
- the other times it happened, and the report as SQL Server wrote it (**.xdl**: SSMS opens it as its graph).

A request that was a deadlock victim says so on its page (error 1205), with a link to the deadlock.

**On a request's page**: when one of its statements was caught in blocking (as the one waiting or the one holding
others up), a line says so and links to the episode.

**Over MCP and in Ask Obzeri**: `sqlserver_blocking` (the chains now and the episodes, or one episode with every
session it held up), `sqlserver_deadlocks` and `sqlserver_waits`.

## How sessions lead to requests

Every SQL Server connection has a session ID (SPID). The collector sees sessions; the apps' traces see statements.
They meet on the session ID and the time:

- **Node apps** (0.22.0 SDK and later): every query span through `tedious` (`mssql`, TypeORM, Sequelize, Knex,
  MikroORM) carries its connection's session ID. tedious doesn't keep it, so the SDK reads it off the TDS packet
  headers SQL Server sends; nothing is queried.
- **.NET apps** over OpenTelemetry: add the session ID as `obzerver.mssql.session_id` (it is
  `SqlConnection.ServerProcessId`); a 10-line EF Core interceptor is in [docs/dotnet.md](dotnet.md#sql-server-session-ids).
- The collector then finds the span with that session ID whose start is within 3 seconds of when SQL Server says the
  request started. For an idle head blocker it's the request that last ran on the session: the one that left the
  transaction open.
- Without a span (an older SDK, a request not sampled, or one still running), the session still leads to its **app
  instance**: SQL Server keeps the client's host name and process ID, and the Node SDK's default instance ID is
  `host:pid`.

A blocked query that is still waiting has no trace yet (the app sends it when it finishes): the live view shows its
app, and the link to the request appears in the history once it has finished.

## Data kept

| Table | What | Kept |
|---|---|---|
| `mssql_servers` | the servers, their status and the latest snapshot | until removed |
| `mssql_blocking` | blocking episodes (with the chain at its worst and the sessions held up) | `OBZERVER_RETENTION_DAYS`, an ongoing one until it ends |
| `mssql_waits` | wait-stats deltas, one row per wait type that changed per sample | `OBZERVER_RETENTION_DAYS` |
| `mssql_deadlocks` | deadlock reports, parsed (and the report itself, for the .xdl) | `OBZERVER_RETENTION_DAYS` |

Removing a server deletes what was collected from it.

## Checking it against a real SQL Server

The tests run on recorded DMV responses (`packages/server/test/fixtures/mssql`). To check the collector against a
real SQL Server, with Docker on your machine:

```bash
npm run build
node scripts/mssql-check.ts          # starts SQL Server 2022 in Docker, checks, removes it (--keep leaves it)
node scripts/mssql-check.ts --image mcr.microsoft.com/mssql/server:2019-latest
node scripts/mssql-check.ts --url 'mssql://sa:Secret123!@localhost:1433'   # a server you already run (an admin login, to set up)
```

It sets up a test database and a read-only login (and confirms the login can't read or change data), starts an
Obzerver server collecting from it every 2 seconds, and runs a small app with the Node SDK where one job holds a
transaction open while two others wait on it. Then it checks the live chain, the episode afterwards with each session
tied to its job, the session IDs on the SDK's spans, a real deadlock between two jobs (read from `system_health`, the
victim tied to the job that got error 1205), the lock waits in the wait stats, and the connection test's
answers for the read-only login, an admin login and a login without `VIEW SERVER STATE`. On Apple Silicon, Docker
Desktop runs the image with Rosetta. The first run pulls the image (about 1.5 GB).
