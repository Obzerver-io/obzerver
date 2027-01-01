# Security: attacks and known vulnerabilities

**Diagnose → Security** has three tabs:

- **Overview:** attacks seen in your traffic, below.
- **Secret leaks:** secrets your own code writes to logs, errors and LLM prompts ([how it works](../README.md#secret-leaks-logs-errors-llm-prompts)).
- **Vulnerabilities:** [packages you run that have a known one](#known-vulnerabilities).

**In Simple mode**, Security is one page in plain words: three questions, what to do about each, and **Done** for what you handled (it comes back if it happens again). It lists critical and high packages only; the rest is in Advanced. It names the apps whose packages can't be seen (those on OpenTelemetry, for example), and doesn't say "safe" for them.

## Attacks seen in your traffic

**Overview** lists attacks found in the requests your apps already report. There is nothing to install or turn on. Obzerver doesn't block anything: it shows who, what they tried, and whether it worked.

| What | When it is listed | When you are told |
|---|---|---|
| **Sign-in attacks** | 10 failed sign-ins within 10 minutes from one address, or on one account from several | At once, and again if one of the accounts that were tried then signs in |
| **Scanners** | A request for a private file (`/.env`, `/.git/config`, `/backup.sql`) or for software that isn't there (`/wp-login.php`) | Only if a private file was really served |
| **Suspicious input** | SQL, script, path traversal, shell commands and the like in a query string or path (or a body, when bodies are recorded) | Only if it broke a query in the database |

Requests are grouped by who sent them, so a thousand tries are one row. Scanners reach every public server all day; they stay on the page and wake nobody up.

**Suspicious input is not proof.** A search for `union select` on a site about SQL looks the same as an attack. What is close to proof is a value with a quote in it and a database that answers *syntax error* in the same request: that value was put into the SQL text, and the attack is marked **reached the database**, with the query. This works for an honest `O'Brien` too: the hole is the same.

## Who is told

Every project has the **Attack on an app** alert, in the app only until you add email or Slack to it. **Tell me about: every** adds scanners and stray input. In Simple mode it is the switch **Someone attacks my app**.

**Mark handled** closes an attack; if the same address comes back, it is listed as a new one. **Ignore** stops alerts about that address for good, for your own security tests.

## Sign-in requests

A `POST` to a path that ends like a sign-in is one: `/login`, `/auth/sign-in`, `/sessions`, `/api/auth/sign-in/email`, `/api/trpc/auth.login`. A `401`, `403`, `423` or `429` there is a failed try. For a route with a name of its own:

```ts
obzerver.init({ security: { signInRoutes: ['POST /enter'] } });
```

An app that answers a wrong password with `200` can't be followed this way: answer `401`.

## Addresses and accounts

- **An address is sent only with a sign-in, a probe or suspicious input**, and stored only with the attack or failed sign-in it belongs to, never with the request. It goes when your raw data does (7 days by default); failed sign-ins that never became an attack go after a day.
- **Accounts are pseudonyms** (`[EMAIL:7f3a9c21]`), the same ones as everywhere else, so searching logs for the real email finds them. See [redaction](redaction.md).
- **No addresses at all:** `security: { clientAddress: false }`. Sign-in attacks are then found per account only.

**Behind a proxy,** the address comes from `X-Forwarded-For`, read from the right and only past proxies on private networks, so a caller can't pass for someone else. Behind a CDN with public addresses, add its ranges, or every attack seems to come from the CDN:

```ts
obzerver.init({ security: { trustProxy: ['173.245.48.0/20', '103.21.244.0/22'] } });
```

## Apps on OpenTelemetry

The same rules run on the server, on `url.path`, `url.query`, `client.address` and the status code. Without `client.address`, scanners and input are listed under an unknown address, and sign-in attacks aren't found. The page then names the app instead of saying there are no attacks. A private file that was served isn't recognized, because OpenTelemetry doesn't say what kind of answer it was.

- **Python:** set `OTEL_SEMCONV_STABILITY_OPT_IN=http`. Without it, FastAPI and Flask don't send `client.address`.
- **Behind a proxy or a load balancer:** make the app take the address from `X-Forwarded-For`, and only from that proxy (`uvicorn --proxy-headers --forwarded-allow-ips=…`, `ProxyFix` in Flask). For sign-ins, a private address such as `10.0.0.5` is taken for the proxy and ignored: otherwise everyone who mistypes a password would add up to one attacker.
- **Which account was tried isn't reported,** so when someone is guessing passwords, the page says it can't tell whether anyone got in.

## API

- `GET /api/attacks`, `GET /api/attacks/:id`, `POST /api/attacks/:id` with `{ "status": "resolved" | "ignored" | "open" }`.
- MCP and Ask Obzeri: `list_attacks`.

## Known vulnerabilities

The **Vulnerabilities** tab lists the packages your apps have loaded, right now, that have a known vulnerability. One row is one package to upgrade: the versions running, the version that fixes every advisory about it, the apps and environments, and how it got in (`shop-api › express@4.19.2 › path-to-regexp@0.1.7`). Packages are grouped by severity; within one, those with a public exploit come first, then the highest CVSS score. **major** next to a version means the upgrade may need changes in your code.

For Node.js apps it looks at what is loaded, not at a lockfile; for other languages, at [the SBOM of the version that runs](#python-java-net-and-go). A package that is installed and never loaded isn't listed, and a row goes away when no running instance loads the old version any more: when the fix is live, not when it is merged.

### Turning it on

The check is off until someone who manages the project's settings presses **Turn on**, because the server then calls out by itself:

| Called | With | For |
|---|---|---|
| `api.osv.dev` ([OSV.dev](https://osv.dev), which gathers GitHub's and npm's advisories) | Names and versions of packages (npm, PyPI, Maven, NuGet, Go) | Package vulnerabilities |
| `raw.githubusercontent.com` | Nothing | Node.js's own advisories and release dates |

Nothing about your apps, users or traffic is sent. Packages marked `private`, or published to a registry of your own, never leave a Node.js app. An SBOM doesn't always say which packages are yours. For other names you'd rather keep to yourself, list them in the check's settings (`@acme/*`, `com.acme:*`, `github.com/acme/*`).

Everything is checked again every 6 hours, and a newly loaded version within about a minute. When OSV.dev can't be reached, the page says so and keeps what it knew; it is tried again every 10 minutes.

- **No way out to the internet:** set `OBZERVER_OSV_URL` to a mirror (and `OBZERVER_NODE_ADVISORIES_URL`, `OBZERVER_NODE_SCHEDULE_URL`), or `OBZERVER_VULNERABILITIES=off` so no project can turn it on.
- **On everywhere:** `OBZERVER_VULNERABILITIES=on`.

### Python, Java, .NET and Go

OpenTelemetry doesn't say which packages an app uses, but your build can. An **SBOM** is a list of everything in an app or its image. Send one for each version you deploy, from CI, after the build:

```bash
syft "$IMAGE" -o cyclonedx-json > sbom.json     # without an image: syft dir:. -o cyclonedx-json > sbom.json
curl --fail-with-body --retry 3 "https://obzerver.example.com/v1/sbom?service=checkout&version=$VERSION" \
  -H "x-obzerver-key: $OBZERVER_KEY" --data-binary @sbom.json
```

- `service` is the app's `OTEL_SERVICE_NAME`.
- `version` is what the running app reports as `service.version` (`OTEL_RESOURCE_ATTRIBUTES=service.version=1.4.2`). A git tag or a commit SHA is fine, as long as both are the same.
- The key is an ingest key, like the app's own.

[Syft](https://github.com/anchore/syft), Trivy, docker buildx and the CycloneDX plugins all work: any CycloneDX or SPDX 2 file, as JSON, up to 25 MB (gzip with `Content-Encoding: gzip`).

In GitHub Actions:

```yaml
- uses: anchore/sbom-action@v0
  with: { image: "${{ env.IMAGE }}", format: cyclonedx-json, output-file: sbom.json }
- run: |
    curl --fail-with-body --retry 3 "https://obzerver.example.com/v1/sbom?service=checkout&version=${{ github.sha }}" \
      -H "x-obzerver-key: ${{ secrets.OBZERVER_KEY }}" --data-binary @sbom.json
```

**Which SBOM counts:** the one of the version that runs. Send it before or after the deploy; until that version runs, it waits. A running version without one is named on the page and isn't counted as safe. If the app reports no version, its newest SBOM is used. An SBOM sent without `version` counts for every version that has none of its own. Apps that report what they load through `@obzerver/node` don't need one, and theirs isn't used.

The answer says what was found (`"found": { "pypi": 41 }`), what was skipped, and in `note` when the SBOM isn't used yet, and why.

### Who is told

The first check can find years' worth at once, so it is one alert with a summary, and no issues. The same goes for an app's first SBOM. After it, each new **critical or high** one raises the **Known vulnerability** alert and opens an issue (and a ticket, when automatic tickets are on). Another one about the same package is added to the issue it has. Moderate and low ones wait on the page.

**Ignore** covers the advisories known today: the next one about that package is listed again.

### What it doesn't know

- **Whether your code reaches the vulnerable part.** Read the advisory: many need a feature you may not use.
- **Packages bundled into your build**, as Next.js and esbuild do, because they are no longer packages when they run.
- **Some packages loaded with `import` on Node.js older than 22.15.** The page names the apps this applies to.
- **Apps on OpenTelemetry whose SBOM wasn't sent.** The page names them.
- **Whether an app from an SBOM really loads a package.** It is installed, and that is all an SBOM says. The page marks these **installed**.
- **System packages of an image** (Debian, Alpine), and Ruby, PHP and Rust packages.
- **The Node.js version on Bun**, which reports one only for compatibility. Packages are checked as usual.

To send no package names to your own Obzerver server either: `packages: false` in the SDK, or `OBZERVER_PACKAGES=off`.

### API

- `GET /api/vulnerabilities`, `POST /api/vulnerabilities/check`, `PUT /api/vulnerabilities/settings` with `{ "on": true, "exclude": ["@acme/*"] }`.
- `POST /api/vulnerabilities/status` with `{ "name": "lodash", "status": "ignored" | "open", "advisories": ["GHSA-…"] }` (all of them without `advisories`), `POST /api/vulnerabilities/issue` with `{ "name": "lodash" }`. `name` is the package's `id`: `pypi:requests`, `maven:group:artifact`, `nuget:…`, `go:…`, and for npm the name alone.
- `POST /v1/sbom?service=…&version=…` with an ingest key.
- MCP and Ask Obzeri: `list_vulnerabilities`.
