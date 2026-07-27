# Secrets Rotation Runbook

This runbook covers how to rotate credentials and secret values used by XDC SkyNet.

## Principles

- **Never commit `.env` files.** Only `.env.example` templates are kept in git.
- **Rotate on exposure.** If a secret is committed, printed in logs, or otherwise leaked, rotate it immediately.
- **Rotate on departure.** When an operator or integration leaves, rotate any keys they had access to.
- **Use environment variables.** All runtime secrets are read from `process.env` via `dashboard/lib/env.ts`.

## Files that must stay secret

The following patterns are blocked by `.gitignore` **and** the CI `.env files guard`:

```text
.env
.env.local
.env.*.local
```

Allowed in git:

```text
.env.example
dashboard/.env.example
dashboard/.env.local.example
```

## What to rotate

| Secret | Source env var | Rotation steps |
|---|---|---|
| Database password | `DATABASE_URL` | Update Postgres user password; update `DATABASE_URL` in all deployed `.env` files; restart services. |
| API keys | `API_KEYS` | Generate new comma-separated keys; update `.env` files; restart dashboard and WebSocket server. |
| Grafana password | `GRAFANA_PASSWORD` / `GRAFANA_*` | Change in Grafana admin UI; update env vars; restart Grafana. |
| Admin secret | `ADMIN_SECRET` / `ADMIN_API_KEY` | Generate new secret; update env vars; restart services. |
| SMTP / Telegram / Slack | `SMTP_PASS`, `TELEGRAM_BOT_TOKEN`, `SLACK_WEBHOOK_URL` | Revoke/regenerate at provider; update env vars. |
| NextAuth secret | `NEXTAUTH_SECRET` | Generate new secret; update env vars; restart dashboard. |

## Rotation checklist

1. Generate the new secret value.
2. Update the value in **every** deployed `.env` / `.env.local` file (dev, staging, production).
3. Restart all services that read the secret.
4. Verify the service starts without env-validation errors.
5. Revoke the old secret at the source (database, provider, etc.).
6. If the old secret was ever committed to git, treat the repository as exposed and rotate again after purging.

## Historical exposure

A previous incident in this repository hardcoded the credential `xdc_news_2025_secure` in source. It was rotated in PR #110. If you find other hardcoded secrets, file a P0 issue and rotate immediately.

## Local development

Use the checked-in templates to create local env files:

```bash
cp dashboard/.env.example dashboard/.env
cp dashboard/.env.local.example dashboard/.env.local
# Edit the files with local values (never commit)
```
