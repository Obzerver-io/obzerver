# Security

## Reporting a vulnerability

Please report it privately, not in a public issue: open the repository's **Security** tab on GitHub and choose **Report a vulnerability** ([direct link](https://github.com/Obzerver-io/obzerver/security/advisories/new)). Only the maintainers see it.

Helpful to include:

- What an attacker can do, and what they need first (network access, an account and its role, an API key).
- Steps to reproduce, or a request that shows it.
- The version (`obzerver version`) and how the server runs (Docker, Node.js, behind which proxy).

Please don't test against servers that aren't yours, and don't send real people's data. You'll be credited in the advisory unless you'd rather not be.

## Supported versions

Fixes go into the newest release. Update with `docker compose pull && docker compose up -d`, or `npm i @obzerver/server@latest`.

## What counts

The server, the dashboard, the SDKs and plugins in this repository, and the Docker image. For example: getting in without an account, doing more than your role allows, reading another project's data, telemetry that runs as code in the dashboard, or a secret stored or shown where it shouldn't be.

A dashboard opened on purpose (`OBZERVER_PASSWORD=off`, `OBZERVER_OPEN_INGEST=true`) isn't one.

## Running it safely

- Serve it over HTTPS behind a reverse proxy, and set `OBZERVER_PUBLIC_URL` to the `https://` address.
- Set your own `OBZERVER_ENCRYPTION_KEY` and keep it apart from the backups. The key a new server generates is stored next to the database, so a copy of the whole folder holds both.
- Give each app its own ingest key, limited to its environment, and scripts a read key.

How sign-in, keys, roles and encryption work is in the [README](README.md#security-and-api-keys).
