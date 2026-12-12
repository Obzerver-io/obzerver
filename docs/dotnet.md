# Connect a .NET app

![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) **Windows/IIS monitoring (0.28) is part of Obzerver Plus.** Connecting .NET apps over OpenTelemetry stays free. [Free vs Plus](plus.md).

ASP.NET Core apps report to Obzerver through the official OpenTelemetry SDK for .NET, over OTLP/HTTP. For **.NET Framework** apps on IIS (no `Program.cs`), see [.NET Framework: ASP.NET on IIS](#net-framework-aspnet-on-iis-0263). You get requests, SQL Server queries (EF Core and Dapper included), outbound HTTP calls, exceptions, logs, the Runtime page with the thread pool, and your own metrics.

## 1. Packages

```bash
dotnet add package OpenTelemetry.Extensions.Hosting
dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol
dotnet add package OpenTelemetry.Instrumentation.AspNetCore
dotnet add package OpenTelemetry.Instrumentation.Http
dotnet add package OpenTelemetry.Instrumentation.SqlClient
```

On .NET 8, also add `OpenTelemetry.Instrumentation.Runtime` (.NET 9 and later have the `System.Runtime` meter built in).

## 2. Program.cs

```csharp
using OpenTelemetry.Metrics;
using OpenTelemetry.Trace;
using OpenTelemetry.Logs;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddOpenTelemetry()
    .WithTracing(t => t
        .AddAspNetCoreInstrumentation()
        .AddHttpClientInstrumentation()
        .AddSqlClientInstrumentation()
        .AddOtlpExporter())
    .WithMetrics(m => m
        .AddMeter("System.Runtime")      // .NET 9+; on .NET 8: .AddRuntimeInstrumentation()
        .AddMeter("Shop")                // your own meters, by name
        .AddOtlpExporter());

builder.Logging.AddOpenTelemetry(l =>
{
    l.IncludeFormattedMessage = true;
    l.IncludeScopes = true;
    l.AddOtlpExporter();
});
```

The SQL text is what Obzerver groups queries by. Recent `OpenTelemetry.Instrumentation.SqlClient` versions send it; on older ones, turn it on:

```csharp
.AddSqlClientInstrumentation(o => o.SetDbStatementForText = true)
```

Values never leave as typed: Obzerver replaces strings, numbers and `@p0` parameters with `?` before storing the statement.

## 3. Environment

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://obzerver.example.com
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=x-obzerver-key=obz_live_…
OTEL_SERVICE_NAME=orders-api
OTEL_RESOURCE_ATTRIBUTES=service.version=3.1.0,deployment.environment.name=production
```

`OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` matters: the .NET exporter defaults to gRPC on port 4317, which Obzerver doesn't serve.

In `appsettings.json` or Kubernetes, the same names work as environment variables.

## What you'll see

| Obzerver | From |
|---|---|
| Requests, named by route (`GET api/orders/{id}`) | ASP.NET Core spans |
| Queries, named `SELECT Orders`, with SQL Server errors explained (`1205` deadlock, `2627` duplicate key, `-2` timeout…) | SqlClient spans |
| Outbound calls by host | HttpClient spans |
| Connection pools: pool timeouts, and every wait with the interceptor below | exception events; `connection wait` spans |
| Errors grouped by exception type and your own frames | exception events |
| Logs with level, category and the request they came from; `{Placeholders}` filled in | `ILogger` |
| Runtime: CPU, working set, GC heap, collections, pause time, and the **thread pool** (queued work items, threads) | `System.Runtime` meter |
| Custom metrics: counters, histograms, gauges | your `Meter`s |

A thread pool queue that stays above zero means requests are waiting for a thread. The usual cause is blocking on async code (`.Result`, `.Wait()`, `GetAwaiter().GetResult()`) in a request path.

## Custom metrics

```csharp
var meter = new Meter("Shop");
var placed = meter.CreateCounter<long>("orders.placed");
var checkout = meter.CreateHistogram<double>("checkout.duration", "ms");

placed.Add(1, new KeyValuePair<string, object?>("channel", "web"));
checkout.Record(elapsed.TotalMilliseconds);
```

Register the meter's name with `.AddMeter("Shop")`. Counters show per interval; histograms show count, sum, average, min and max.

## Connection-pool waits

SqlClient doesn't report how long a request waited for a pooled connection, so on its own Obzerver can only see a pool that **ran out**: SqlClient's `Timeout expired. The timeout period elapsed prior to obtaining a connection from the pool` (and Npgsql's `The connection pool has been exhausted`) becomes a failed connection wait in the **Connection pools** card on the Queries page, with nothing to add to your app.

To see every wait, time `Open()` with an EF Core interceptor:

```csharp
using System.Data.Common;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore.Diagnostics;

/// Times each connection open: the wait for a free pooled connection (or for a new one when the pool is empty).
public sealed class ConnectionWaitInterceptor : DbConnectionInterceptor
{
    public static readonly ActivitySource Source = new("Obzerver.ConnectionWait");
    static readonly ConditionalWeakTable<DbConnection, Activity> Waits = new();

    static void Start(DbConnection c)
    {
        var a = Source.StartActivity("connection wait");
        if (a is null) return;
        a.SetTag("db.system.name", "microsoft.sql_server");
        if (c is SqlConnection) a.SetTag("db.client.connection.pool.max", new SqlConnectionStringBuilder(c.ConnectionString).MaxPoolSize);
        Waits.AddOrUpdate(c, a);
    }

    static void Stop(DbConnection c, Exception? error)
    {
        if (!Waits.TryGetValue(c, out var a)) return;
        Waits.Remove(c);
        if (error is not null) a.SetStatus(ActivityStatusCode.Error, error.Message);
        a.Dispose();
    }

    public override InterceptionResult ConnectionOpening(DbConnection c, ConnectionEventData e, InterceptionResult r) { Start(c); return r; }
    public override ValueTask<InterceptionResult> ConnectionOpeningAsync(DbConnection c, ConnectionEventData e, InterceptionResult r, CancellationToken ct = default) { Start(c); return ValueTask.FromResult(r); }
    public override void ConnectionOpened(DbConnection c, ConnectionEndEventData e) => Stop(c, null);
    public override Task ConnectionOpenedAsync(DbConnection c, ConnectionEndEventData e, CancellationToken ct = default) { Stop(c, null); return Task.CompletedTask; }
    public override void ConnectionFailed(DbConnection c, ConnectionErrorEventData e) => Stop(c, e.Exception);
    public override Task ConnectionFailedAsync(DbConnection c, ConnectionErrorEventData e, CancellationToken ct = default) { Stop(c, e.Exception); return Task.CompletedTask; }
}
```

Register it, and its source:

```csharp
builder.Services.AddDbContext<ShopContext>(o => o.UseSqlServer(cs).AddInterceptors(new ConnectionWaitInterceptor()));
// in .WithTracing(t => t…)
    .AddSource("Obzerver.ConnectionWait")
```

Each wait is then a `connection wait (mssql)` span inside its request, like the Node SDK's: how long it waited, and the pool's size (`Max Pool Size`). Opens that took under 1 ms (a free connection) are left out. The measured time also includes opening a new connection when the pool has none, and the first login after a restart.

Without EF Core (Dapper, plain `SqlConnection`), wrap the open the same way:

```csharp
using (var wait = ConnectionWaitInterceptor.Source.StartActivity("connection wait"))
{
    wait?.SetTag("db.system.name", "microsoft.sql_server");
    await conn.OpenAsync(ct);
}
```

Any span named `connection wait` (or with `obzerver.span.kind` = `pool`) is read this way, from any language: `db.system.name` says which database, `db.client.connection.pool.max` (or `obzerver.pool.size`) the pool's size, and `obzerver.pool.waiting` how many calls were ahead of it, if your pool tells you.

## SQL Server session IDs

The [SQL Server collector](sqlserver.md) sees sessions: who is blocked, who is blocking. To lead from a session to the
request that sent its statement, each query span needs its connection's session ID (SPID). SqlClient knows it as
`SqlConnection.ServerProcessId`; add it as `obzerver.mssql.session_id` where the SqlClient instrumentation enriches its
spans (`OpenTelemetry.Instrumentation.SqlClient` 1.15 and later):

```csharp
.AddSqlClientInstrumentation(o => o.EnrichWithSqlCommand = (activity, command) =>
{
    if (command is Microsoft.Data.SqlClient.SqlCommand { Connection: { } c } && c.ServerProcessId > 0)
        activity.SetTag("obzerver.mssql.session_id", c.ServerProcessId);
})
```

Without it, a session still leads to the app when the app's `service.instance.id` is `<host>:<process id>` (what SQL
Server keeps for each session), but not to the request.

## Hazelcast (0.25.3)

The Hazelcast .NET client doesn't emit traces, so its calls don't show on their own: a slow cache read is just time
inside the handler. A small wrapper makes each call a span that Obzerver treats as a cache read or write:

- the waterfall shows `hazelcast GET products` inside the request, with its time and whether it found the key;
- **Queries** lists each map and operation with its calls per request, p95, N+1 suspects and **hit ratio**.

![Hazelcast on Queries: the map's reads with their hit ratio, next to the SQL](screenshots/queries-cache.png)

```csharp
using System.Diagnostics;
using Hazelcast.DistributedObjects;

/// Hazelcast calls as spans: the operation and the map, whether a read found its key; never the key or the value.
public sealed class TracedMap<TKey, TValue>
{
    static readonly ActivitySource Source = new("App.Hazelcast");
    readonly IHMap<TKey, TValue> _map;
    public TracedMap(IHMap<TKey, TValue> map) => _map = map;

    public async Task<TValue?> GetAsync(TKey key)
    {
        using var a = Start("GET");
        var value = await _map.GetAsync(key);
        a?.SetTag("cache.hit", value is not null);
        return value;
    }

    public async Task SetAsync(TKey key, TValue value, TimeSpan ttl)
    {
        using var a = Start("SET");
        await _map.SetAsync(key, value, ttl);
    }

    public async Task RemoveAsync(TKey key)
    {
        using var a = Start("REMOVE");
        await _map.RemoveAsync(key);
    }

    Activity? Start(string op)
    {
        var a = Source.StartActivity($"{op} {_map.Name}", ActivityKind.Client);
        a?.SetTag("db.system.name", "hazelcast");
        a?.SetTag("db.operation.name", op);
        a?.SetTag("db.collection.name", _map.Name);
        return a;
    }
}
```

Use it where the app gets its maps, `new TracedMap<string, Product>(await client.GetMapAsync<string, Product>("products"))`, and
add its source next to the other instrumentation in `Program.cs`:

```csharp
.WithTracing(t => t.AddSource("App.Hazelcast") /* , the rest as above */)
```

If the app already reads the cache through its own interface registered in DI (an `IProductCache`, say), put the spans
in that class, or register a decorator for it once with Scrutor's `services.Decorate<IProductCache, TracedProductCache>()`,
and the rest of the code doesn't change.

Any span with `db.system.name` set to `hazelcast` (or `memcached`, `aerospike`, `couchbase`, `ignite`…) and a
`cache.hit` tag gets the same treatment, so other caches and languages work the same way. Hazelcast doesn't appear on
the Databases list (that list comes from versions the Node SDK reports).

## Users and tenants

Set them on the request's span, for example in middleware after authentication:

```csharp
app.Use(async (ctx, next) =>
{
    var span = System.Diagnostics.Activity.Current;
    span?.SetTag("enduser.id", ctx.User.FindFirst("sub")?.Value);
    span?.SetTag("tenant.id", ctx.User.FindFirst("tenant")?.Value);
    await next();
});
```

## .NET Framework: ASP.NET on IIS (0.26.3)

Older apps on .NET Framework (ASP.NET, MVC, Web API, WCF on IIS) have no `Program.cs`. They connect with the **OpenTelemetry .NET automatic instrumentation**, without code changes. It supports .NET Framework **4.6.2 and later**; 4.5.x and earlier aren't supported.

On the IIS server, as an administrator:

```powershell
# 1. The module
$module_url = "https://github.com/open-telemetry/opentelemetry-dotnet-instrumentation/releases/latest/download/OpenTelemetry.DotNet.Auto.psm1"
$download_path = Join-Path $env:temp "OpenTelemetry.DotNet.Auto.psm1"
Invoke-WebRequest -Uri $module_url -OutFile $download_path -UseBasicParsing
Import-Module $download_path

# 2. Install it, and register it for IIS
Install-OpenTelemetryCore
Register-OpenTelemetryForIIS
```

> **`Register-OpenTelemetryForIIS` restarts IIS.** Every site on the server goes down for a moment: do it in a maintenance window.

Then, in each app's `Web.config`, the same settings as above, as `appSettings`:

```xml
<configuration>
  <appSettings>
    <add key="OTEL_SERVICE_NAME" value="orders-legacy" />
    <add key="OTEL_EXPORTER_OTLP_ENDPOINT" value="https://obzerver.example.com" />
    <add key="OTEL_EXPORTER_OTLP_PROTOCOL" value="http/protobuf" />
    <add key="OTEL_EXPORTER_OTLP_HEADERS" value="x-obzerver-key=obz_live_…" />
    <add key="OTEL_RESOURCE_ATTRIBUTES" value="service.version=7.4.2,deployment.environment.name=production" />
  </appSettings>
</configuration>
```

Recycle the application pool so the app reads them.

**What you see:** requests (ASP.NET and MVC), outbound calls (`HttpClient`, `WebClient`), SQL queries (ADO.NET, `SqlClient`), WCF client calls, and exceptions, on the same pages as a .NET app.

**Recycles and restarts:** each worker process (`w3wp.exe`) reports as its own instance. When an application pool recycles, a new instance appears on the same version, and the investigation's runtime check (check 7) reports it when it happens around the start of an incident. The *reason* for a recycle (a schedule, a memory limit, idle time, a crash) is in the Windows event log, which Obzerver doesn't read yet; it comes with Windows/IIS support in Obzerver Plus.

**Runtime metrics are thinner than on .NET:** .NET Framework has no `System.Runtime` meter, so the thread pool queue and some GC numbers may be missing. Check 7 then says it has no thread pool data rather than ruling starvation out.

Not tested against a real IIS server yet: tell us what a real app shows.

## Not available yet

- The CPU profiler (Node SDK only).
- OTLP over gRPC: use `http/protobuf`.

## Tested with

Payloads shaped like the .NET SDK's (resource, `System.Runtime` metric names, `ILogger` scopes and `{OriginalFormat}`, SqlClient attributes) in the test suite. Tell us if a real app shows something different.
