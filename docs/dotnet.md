# Connect a .NET app

ASP.NET Core apps report to Obzerver through the official OpenTelemetry SDK for .NET, over OTLP/HTTP. You get requests, SQL Server queries (EF Core and Dapper included), outbound HTTP calls, exceptions, logs, the Runtime page with the thread pool, and your own metrics.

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

## Not available yet

- The CPU profiler (Node SDK only).
- OTLP over gRPC: use `http/protobuf`.

## Tested with

Payloads shaped like the .NET SDK's (resource, `System.Runtime` metric names, `ILogger` scopes and `{OriginalFormat}`, SqlClient attributes) in the test suite. Tell us if a real app shows something different.
