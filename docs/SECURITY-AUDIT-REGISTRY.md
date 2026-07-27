# Security Audit Registry + Bug-Bounty/Disclosure Feed

Issue #665. Three related security capabilities:

1. **Security audit registry** — a single view of the audits covering the
   XDC protocol, clients, contracts, and infrastructure, combining a curated
   in-git registry with operator-registered audits, plus a freshness
   classification so stale audit coverage is visible at a glance.
2. **Bug-bounty programs** — a curated in-git list of active bug-bounty /
   responsible-disclosure programs, surfaced read-only through the API.
3. **Disclosure feed** — operator-enabled external advisory feeds, scanned
   by a background job that stores advisories and raises deduped alerts for
   critical/high disclosures.

## Audit registry

### Sources

- **Curated in-git audits** (`CURATED_SECURITY_AUDITS` in
  `dashboard/lib/security-audit-registry.ts`) — extended in git as public
  reports are published, mirroring the client CVE registry pattern
  (`CLIENT_CVE_REGISTRY`). Only audits with a public, verifiable report
  belong here.
- **Operator-registered audits** — submitted via
  `POST /api/v1/security/audits` and persisted in
  `skynet.security_audits` (migration 207). The upsert key is the audit id:
  re-posting the same id updates the earlier registration, and an operator
  entry wins over a curated entry with the same id so in-git data can be
  corrected without a redeploy.

Registry data is treated as hostile input: every entry is strictly validated
(slug id, HTTPS report URL, ISO `YYYY-MM-DD` date, `completed` /
`in-progress` / `planned` status vocabulary, non-negative finding counts)
and anything invalid fails closed.

### Freshness

Completed audits are classified by age (`classifyAuditFreshness`):

- **current** — completed within the last 365 days;
- **aging** — 365–730 days old;
- **stale** — older than 730 days;
- **pending** — `planned` / `in-progress` (not coverage yet).

`GET /api/v1/security/audits` returns the merged registry, the per-status /
per-freshness summary, aggregate finding counts, and the newest completed
audit date.

## Bug-bounty programs

`CURATED_BUG_BOUNTY_PROGRAMS` (same module) lists active programs — name,
platform, HTTPS policy page, scope, advertised maximum bounty — and is
returned read-only by `GET /api/v1/security/audits`. Extended in git as
programs launch.

## Disclosure feed

- **Curated feeds** (`CURATED_DISCLOSURE_FEEDS`) — well-known public
  advisory feeds (GitHub global security advisories). All ship **disabled**;
  enabling one is a deliberate operator decision:
  `DISCLOSURE_FEEDS=github-advisories`.
- **Operator feeds** — arbitrary HTTPS JSON feeds via `DISCLOSURE_FEED_URLS`
  (comma-separated URLs). Both the generic shape
  (`{ id, title, severity, url?, publishedAt? }`) and the GitHub
  security-advisory shape (`ghsa_id` / `cve_id`, `summary`, `severity`,
  `html_url`, `published_at`) are accepted; severities are normalized to
  `critical` | `high` | `medium` | `low` | `info`.

Feed data fails closed: items that do not strictly validate are dropped, the
result is capped per feed, and a dead feed URL only logs a warning.

The `DisclosureFeedMonitor` background job (default every 6 h,
`DISCLOSURE_FEED_SCAN_INTERVAL_MS`) fetches enabled feeds, upserts
advisories into `skynet.security_disclosures` (migration 207), and raises
one deduped `skynet.alerts` row per critical/high advisory (fingerprint
`security-disclosure-<feed>-<advisory id>`).

## API

- `GET /api/v1/security/audits` — public; merged registry + freshness
  summary + bug-bounty programs (`storageReady:false` until migration 207 is
  applied).
- `POST /api/v1/security/audits` — authenticated; register/update an audit:
  `{ id, firm, scope, auditDate, reportUrl, status, findings?, notes? }`.
- `GET /api/v1/security/disclosures` — public; stored advisories, filterable
  via `?severity=` and `?limit=`.
- `POST /api/v1/security/disclosures` — authenticated; trigger an
  out-of-band feed scan.

## Configuration

See the "Security Audit Registry + Bug-Bounty/Disclosure Feed — Issue #665"
block in `dashboard/.env.example`.

## Tests

- `dashboard/__tests__/lib/security-audit-registry.test.ts` — validation,
  freshness, merge/summary, advisory parsing, feed resolution.
- `dashboard/__tests__/lib/security-audit-registry-migration.test.ts` —
  static guard for migration 207.
- `dashboard/__tests__/api/v1/security-audit-registry.test.ts` — the four
  route handlers (DB mocked).
