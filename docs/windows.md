# Running Obzerver on Windows, behind IIS

*0.29.2.* The Obzerver server on a Windows Server, as a Windows service, with IIS in front for the address and HTTPS. This is for running Obzerver itself; to monitor IIS and its application pools, see [iis.md](iis.md) (Plus).

```
browsers, apps ──HTTPS──▶ IIS site (obzerver.company.com) ──▶ Obzerver service on 127.0.0.1:4319 ──▶ C:\obzerver\data
```

Docker on a Windows Server needs Linux containers, which most Windows servers don't run, so this guide uses Node directly. On a machine with Docker, the image is simpler: see the README.

## 1. Node and Obzerver

1. Install **Node.js 22.18 or newer** (the LTS MSI from nodejs.org), for all users. It goes to `C:\Program Files\nodejs`.
2. Make a folder for Obzerver and install the server in it (PowerShell, as an administrator):

   ```powershell
   mkdir C:\obzerver\data
   cd C:\obzerver
   npm init -y
   npm install @obzerver/server
   ```

   **Obzerver Plus:** also put the `.npmrc` from your welcome email in `C:\obzerver`, set `OBZERVER_NPM_TOKEN` to your token for this window (`$env:OBZERVER_NPM_TOKEN = "obz_pls_…"`), run `npm install @obzerver/plus`, and copy your license file to `C:\obzerver\obzerver-plus.lic`.

3. Try it once by hand:

   ```powershell
   $env:OBZERVER_DB = "C:\obzerver\data\obzerver.db"
   node node_modules\@obzerver\server\dist\cli.js start
   ```

   It prints a dashboard password and your first ingest key, once. Keep them. Open http://localhost:4319, sign in with the password and create the owner account. Then stop it with Ctrl+C.

## 2. A Windows service

Obzerver runs as a service with [WinSW](https://github.com/winsw/winsw), so it starts with the machine and restarts if it stops.

1. Download WinSW's `WinSW-x64.exe` from its releases page, save it as `C:\obzerver\obzerver-service.exe`.
2. Copy [`deploy/windows/obzerver-service.xml`](../deploy/windows/obzerver-service.xml) next to it, and set `OBZERVER_PUBLIC_URL` to your site's address (and, for Plus, uncomment the license line).
3. Install and start it:

   ```powershell
   cd C:\obzerver
   .\obzerver-service.exe install
   .\obzerver-service.exe start
   ```

It listens on `127.0.0.1:4319` only, so nothing outside the machine reaches it except through IIS. Its output is in `C:\obzerver\obzerver-service.out.log` (and `.err.log`), rolled at 10 MB. `.\obzerver-service.exe stop` stops it cleanly: Obzerver closes its database within the 30 seconds it is given.

The service runs as Local System by default. To run it as a less privileged account, give that account *Modify* on `C:\obzerver\data` and set it in Services → Obzerver → Log On.

## 3. IIS in front

1. Install IIS's **URL Rewrite** and **Application Request Routing (ARR)** modules (both from Microsoft, free).
2. Turn ARR's proxy on, without buffering (Live mode and Ask Obzeri stream their answers), and allow the header that tells Obzerver the browser used HTTPS:

   ```powershell
   $appcmd = "$env:windir\system32\inetsrv\appcmd.exe"
   & $appcmd set config -section:system.webServer/proxy /enabled:"True" /preserveHostHeader:"True" /responseBufferLimit:"0" /timeout:"00:05:00" /includePortInXForwardedFor:"False" /commit:apphost
   & $appcmd set config -section:system.webServer/rewrite/allowedServerVariables /+"[name='HTTP_X_FORWARDED_PROTO']" /commit:apphost
   ```

3. Make a site for Obzerver (for example `obzerver.company.com`) with an HTTPS binding and your certificate, whose folder holds only [`deploy/windows/web.config`](../deploy/windows/web.config) (for example `C:\inetpub\obzerver`).
4. Open `https://obzerver.company.com`. The dashboard, the API, OTLP (`/v1/traces`, `/v1/metrics`, `/v1/logs`), status pages and MCP all go through the site.

What the `web.config` does: it sends every request to `http://127.0.0.1:4319`, turns compression off for the site (it would hold streamed answers back), and accepts requests up to 100 MB (OTLP batches can be larger than IIS's default 30 MB).

## 4. Connecting apps

Apps send to the IIS address, like any other Obzerver: `OBZERVER_ENDPOINT=https://obzerver.company.com` for Node apps, and `OTEL_EXPORTER_OTLP_ENDPOINT=https://obzerver.company.com` with the header `x-obzerver-key=<ingest key>` for .NET, Python, Java and the OpenTelemetry Collector (see [dotnet.md](dotnet.md) and [iis.md](iis.md)).

## Updating, backups

- **Update:** `cd C:\obzerver`, `.\obzerver-service.exe stop`, `npm install @obzerver/server@latest` (and `@obzerver/plus@latest`), `.\obzerver-service.exe start`. Obzerver updates its database by itself when it starts.
- **Back up:** stop the service and copy `C:\obzerver\data`, or back the folder up with a tool that takes consistent snapshots (VSS). Copying the database while the service writes to it can give a broken copy.
- **Locked out:** `node node_modules\@obzerver\server\dist\cli.js users reset <email>` (with `OBZERVER_DB` set) prints a link to set a new password.

## What's checked

Every change to Obzerver runs on Windows in CI (`windows-latest`): the server's tests, and the server started with demo data and asked for its health and its dashboard, as it runs behind IIS. IIS itself (the modules and `web.config` above) isn't part of CI.
