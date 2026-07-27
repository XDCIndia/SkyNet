# Threat-Intel Feed Integration & Security Monitor Templates

Issue #687. Two related security capabilities:

1. **Threat-intel feed integration** — matches infrastructure SkyNet already
   observes (devp2p peer IPs, watched contract addresses) against
   threat-intelligence indicators of compromise (IoCs) and raises deduped
   alerts on hits.
2. **Security monitor template library** — a curated set of ready-made
   alert-rule templates that instantiate into live `skynet.alert_rules`
   monitors with one API call.

## Threat-intel feed integration

### Indicator sources

- **Curated in-git indicators** (`CURATED_THREAT_IOCS` in
  `dashboard/lib/threat-intel.ts`) — extended in git as ecosystem incidents
  land, mirroring the client CVE registry pattern (`CLIENT_CVE_REGISTRY`).
- **Curated external feeds** (`CURATED_THREAT_FEEDS`) — well-known public
  feeds (stamparm/ipsum, abuse.ch URLhaus, OpenPhish). All ship **disabled**;
  enabling one is a deliberate operator decision:
  `THREAT_INTEL_FEEDS=ipsum,urlhaus`.
- **Operator feeds** — arbitrary HTTPS feeds via `THREAT_INTEL_FEED_URLS`,
  comma-separated `url|type|format` entries (`type`: `ipv4` | `domain` |
  `address`, `format`: `text` | `json`; both default to `ipv4`/`text`).

Feed data is treated as hostile input: every indicator is normalized and
strictly validated per type, and anything invalid is dropped (fail closed) —
a garbage feed line never pages operators. Feeds are fetched with a bounded
timeout and byte cap; a failed feed only logs a warning.

### Matching

The `ThreatIntelMonitor` background job (default every 30 min,
`THREAT_INTEL_SCAN_INTERVAL_MS`) collects observations:

- `peer_ip` — IPs extracted from active enode URLs in `skynet.peers`;
- `watched_address` — addresses of active `skynet.contract_watches`.

Exact-lookup matching only. Hits are upserted into
`skynet.threat_intel_matches` (migration 187) and raise one deduped
`skynet.alerts` row per (indicator, observation); matches that stop being
observed auto-resolve. A missing migration degrades silently (alerts still
fire; persistence is skipped).

### API

- `GET /api/v1/security/threat-intel` — feed status + matches
  (`?all=1` includes resolved, `?limit=N` caps results). Dashboard read
  requests are served without an API key.
- `POST /api/v1/security/threat-intel` — trigger an out-of-band scan
  (authenticated).

## Security monitor template library

`SECURITY_MONITOR_TEMPLATES` (`dashboard/lib/security-monitor-templates.ts`)
ships curated monitors — node offline, sync stall risk, falling behind the
fleet, low peer count (eclipse-attack precursor), disk/CPU/memory pressure,
stale client version — each with conservative default thresholds, hysteresis
where a dead band makes sense, and the security rationale for the operator.

### API

- `GET /api/v1/security/monitor-templates` — list the library.
- `POST /api/v1/security/monitor-templates` — instantiate a template into a
  live `skynet.alert_rules` row (authenticated). Body:
  `{ templateId, name?, thresholdValue?, durationMinutes?, severity?, nodeId?, isActive? }`.

Overrides are validated against the template's threshold bounds before any
insert, so a template can never mint a rule the alert engine would reject.
Instantiated rules are ordinary alert rules: they evaluate through the
canonical alert engine and can be edited/disabled via
`/api/v1/alerts/rules`.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `THREAT_INTEL_SCAN_INTERVAL_MS` | `1800000` | Scan interval (30 min) |
| `THREAT_INTEL_FEEDS` | _(empty)_ | Curated feed ids to enable |
| `THREAT_INTEL_FEED_URLS` | _(empty)_ | Extra `url\|type\|format` feeds |
| `ENABLE_THREAT_INTEL_MONITOR` | `true` | Set `false` to disable the job |

## Database

Migration `187_threat_intel` creates `skynet.threat_intel_matches`
(up/down pair in `dashboard/migrations/`). Fleet-level matches store an
empty-string `node_id` sentinel so the upsert key stays deterministic
(NULLs never conflict in Postgres).
