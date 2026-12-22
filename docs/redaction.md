# Redaction (0.25.4)

![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) **Since 0.28.1:** the built-in rules, and switching personal data on or off, are free; adding your own field names and patterns is Obzerver Plus. Rules added while licensed keep applying (and can be removed). [Free vs Plus](plus.md).

Obzerver takes sensitive data out **before it is stored**, not when it is shown. Whatever never reaches the database can't come back out through the API, the MCP server, an export or a backup. Nothing has to be remembered by the developer: it is on by default.

It happens in two places:

| Where | What | Rules |
|---|---|---|
| **In the app** (`@obzerver/node`) | everything, before it is sent | the SDK's own, plus the `redaction` option |
| **At the collector** | everything that arrives, before it is written | full defaults for OpenTelemetry apps (other languages, older SDKs); the project's own rules (Settings → Data and privacy → Redaction) for every app |

![Settings → Data and privacy → Redaction](screenshots/settings-redaction.png)

## What is taken out

| Kind | Becomes | Why that way |
|---|---|---|
| Secrets: passwords, connection-string passwords, auth headers, cookies, bearer tokens and JWTs, cloud and API keys, PEM keys | `[REDACTED]` | Nothing to debug with; they are also reported as leaks (*Secret leaks* in the README). |
| Email addresses | `[EMAIL:7f3a9c21]` | A **pseudonym**: see below. |
| Phone numbers | `[PHONE:0b19e4d2]` | A pseudonym. |
| IP addresses | `[IP:c4410e8a]` | A pseudonym. |
| Card numbers (Luhn-checked) | `[CARD]` | Never useful in telemetry. |
| IBANs (check digits verified) | `[IBAN]` | Never useful in telemetry. |
| US SSNs | `[SSN]` | Never useful in telemetry. |

The patterns are narrow on purpose: dates, prices, versions, order numbers, ids and timestamps stay. URL-encoded addresses (`a%40b.com`, `%2B972…`) are caught too.

## Pseudonyms: no debugging cost

An email replaced by `[EMAIL]` would make *"why did checkout fail for dana@acme.io?"* unanswerable. So emails, phone numbers and IPs become a short token that is **the same every time for the same value**:

- Every log line, request and error of one customer carries the same `[EMAIL:7f3a9c21]`, so you can still follow them across the app.
- **Search by the real value works.** Type `Dana@Acme.io` in the search on Requests or Logs: the server works out its token and finds them. Upper and lower case don't matter for emails, nor spaces, dashes and brackets in phone numbers (`+972 50-123-4567` finds `+972501234567`; write the number the way the app has it, with or without the country code).
- The value itself is never stored, and the token can't be reversed: it is an HMAC-SHA256 (8 hex characters) keyed by a secret derived from the app's ingest key.

The collector keeps that secret **in memory only**, from the keys apps send with. After a server restart, searching by a real value works again once each app has sent a batch (within seconds for a live app).

The user id you set yourself (`setUser`) is kept as you set it: that is a choice you made in code, and it is what *Users* is built on.

## Separate rules per signal

Logs, traces, database statements and LLM conversations have different shapes, so each has its own rules:

| Signal | Covers |
|---|---|
| `logs` | log messages and attributes, error messages and stacks, source context lines |
| `traces` | request names, paths, query strings, headers, bodies, outbound URLs, span names and attributes |
| `sql` | database statements and their attributes (values in statements are already stripped) |
| `llm` | prompts, responses, tool arguments and results |

## In the app

```ts
// obzerver.config.ts (or the options passed to init)
export default {
  redaction: {
    pii: true,                         // personal data out everywhere (default); false = secrets only
    pseudonymize: true,                // emails, phones, IPs as stable tokens (default); false = [EMAIL] etc.
    keys: ['nationalId'],              // more field names, for every signal
    logs: { patterns: [{ name: 'order', pattern: /ORD-\d{6}/ }] },  // → [ORDER]
    llm: { pii: ['email', 'phone'] }, // only some kinds for one signal
    sql: { pii: false },               // or none
  },
};
```

`OBZERVER_REDACT_PII=off` turns personal data off without code (secrets are always masked). `redaction: false` turns the SDK's redaction off entirely; the collector still applies its rules.

**Query strings (0.32.3).** Request details keep each request's query string, redacted by the rules above. When your query strings carry user input (a search box, an email, tRPC's whole `input`), `http: { queryValues: false }` keeps only their shape: `page=number&q=string`, and a JSON value as its keys and types. Requests captured as failed or slow (`http.capture`) keep the values, redacted.

## At the collector

**Settings → Data and privacy → Redaction** has one tab per area (Logs and errors, Traces, Database, LLM); a dot marks a tab with its own rules, and its badge counts what was taken out in the last 30 days. Per tab:

- **Personal data out** for apps that send over OpenTelemetry (on by default).
- **More fields**: names whose values are always masked (`x-tenant-secret, nationalId`).
- **Patterns**: a name and a regular expression; matches become `[NAME]`. A pattern that doesn't compile is refused when saving.

The rules apply to every app from the moment they are saved, and to nothing already stored. The same is available as `GET`/`PUT /api/redaction`.

The card also shows what was taken out in the last 30 days: per kind and signal, in the apps and at the collector. Only counts are ever sent or kept.
