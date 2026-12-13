# IIS ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square)

*Obzerver Plus, 0.29.1.* What IIS itself sees on your Windows servers, around the .NET apps you already trace over OpenTelemetry:

- **Application pools:** each pool's state (Running, Stopped, Disabled…) and how long it has been up, on each server.
- **Why pools restarted:** every recycle with its reason (regular time interval, scheduled time, request limit, private or virtual memory limit, configuration change, on demand, an unhealthy ISAPI), worker process **crashes** with their exit code, **hangs** (a worker that stopped answering pings, or took too long to shut down), idle shutdowns, and pools **disabled by rapid-fail protection**. Read from WAS's own events in the System event log.
- **Sites:** requests, rejected requests, the **request queue** (now, at its longest, and how long the oldest request waited in it), connections and threads.
- **What HTTP.sys refused:** requests IIS answered itself before any app saw them, from the HTTPERR log, grouped by status, reason and pool: `503 QueueFull` (the pool couldn't keep up), `503 AppOffline` (the pool is stopped or was disabled), `ConnLimit`, `Connection_Abandoned_By_AppPool` (often a crash)… Your app's traces can't show these, because the app never got them.

![IIS: pools, sites and the request queue](screenshots/iis.png)

| | |
|---|---|
| ![Why pools restarted: rapid-fail protection, crashes with exit codes, hangs, recycles by reason](screenshots/iis-events.png) | ![HTTP.sys: 503 QueueFull and AppOffline by pool, and the refused requests](screenshots/iis-errors.png) |

The page is **Runtime → IIS** in Advanced mode. It appears once a server reports, and Ask Obzeri and MCP clients get it through the `iis` tool.

## Setting it up

Nothing to set up in Obzerver: each Windows server sends its data with the **OpenTelemetry Collector Contrib** (the Windows MSI, run as a service), which has an IIS receiver, a Windows event log receiver and a file log receiver.

1. Install the OpenTelemetry Collector Contrib on each server running IIS.
2. Put this in its `config.yaml`, with your Obzerver server's address and an ingest key (Settings → API keys).
3. Restart the service. Pools and sites show within a minute; recycles, crashes and HTTP.sys errors as they happen.

```yaml
receivers:
  iis:
    collection_interval: 30s
  windowseventlog/system:
    channel: System
  filelog/httperr:
    include: ['C:\Windows\System32\LogFiles\HTTPERR\*.log']
processors:
  resourcedetection:
    detectors: [system]
  resource:
    attributes:
      - { key: service.name, value: iis, action: upsert }
  filter/was-only:
    logs:
      log_record: ['body["provider"]["name"] != "Microsoft-Windows-WAS"']
  filter/no-headers:
    logs:
      log_record: ['IsMatch(body, "^#")']
  batch: {}
exporters:
  otlphttp:
    endpoint: https://obzerver.example.com
    headers: { x-obzerver-key: "<ingest key>" }
service:
  pipelines:
    metrics: { receivers: [iis], processors: [resourcedetection, resource, batch], exporters: [otlphttp] }
    logs/was: { receivers: [windowseventlog/system], processors: [filter/was-only, resourcedetection, resource, batch], exporters: [otlphttp] }
    logs/httperr: { receivers: [filelog/httperr], processors: [filter/no-headers, resourcedetection, resource, batch], exporters: [otlphttp] }
```

The same configuration is on the IIS page, with a copy button, until the first server reports.

- `iis`: the IIS receiver reads IIS's performance counters (`iis.request.count`, `iis.request.rejected`, `iis.request.queue.count`, `iis.request.queue.age.max`, `iis.connection.active`, `iis.thread.active`, `iis.application_pool.state`, `iis.application_pool.uptime`). The site and pool it names on each resource become labels.
- `windowseventlog/system` with `filter/was-only`: only WAS's records (provider `Microsoft-Windows-WAS`) are sent. Turn on **Generate Recycle Event Log Entry** for the reasons you want logged (the pool's Advanced Settings → Recycling); IIS logs time, memory and configuration recycles by default.
- `filelog/httperr`: HTTP.sys's error log, at `%SystemRoot%\System32\LogFiles\HTTPERR`, without its `#` header lines.
- `resourcedetection` names each server (`host.name`), so pools on two servers stay apart.

Your .NET apps on IIS keep reporting their requests, errors and runtime (thread pool, GC) over OpenTelemetry as before: Connect an app → .NET.

## How it's read

Nothing is stored twice: IIS metrics go into the metrics table and WAS records and HTTPERR lines into the logs, with their retention. A pool's state comes from APP_POOL_WAS's *Current Application Pool State* (3 is Running, 5 Disabled). A recycle's reason comes from the event's message, or from its event id when the receiver sends raw XML (`raw: true`). HTTPERR lines are read by their last four fields (status, site, reason, queue), so the format with or without `streamid` both work, and their time is the line's own.

Without Plus, the page says IIS is part of Obzerver Plus, and its API answers `402`.
