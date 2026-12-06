Recorded DMV responses for the SQL Server collector's tests (0.22.0), in the shape tedious hands rows over: one object
per row, column name → value, `bigint` columns (DATEDIFF_BIG, the wait-stats counters) as strings.

- `info-*.json`: `SQL_INFO` for a read-only login, a sysadmin, a login without VIEW SERVER STATE, and Azure SQL Database.
- `uptime.json`, `uptime-60s.json`: `SQL_UPTIME`, a minute apart.
- `blocking-1.json`, `blocking-2.json`, `blocking-3.json`: `SQL_BLOCKING`, three polls 15 s apart. shop-api's session 57
  (web-1, pid 4242) holds a transaction open while idle; 63 waits on it, 71 waits on 63, 80 reads the same rows; in the
  second poll 85 joins; in the third the transaction has committed. In the first, reports-api's 90 holds up 91 for
  300 ms (under the 1 s threshold: live only, no episode).
- `waits-1.json`, `waits-2.json`: `SQL_WAITS` a minute apart; `waits-cleared.json`: after `DBCC SQLPERF('sys.dm_os_wait_stats', CLEAR)`.

`scripts/mssql-check.ts` checks the same queries against a real SQL Server in Docker.
