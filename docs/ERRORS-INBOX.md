# Errors Inbox + Dashboard RUM (#692)

A Sentry-style errors inbox for SkyNet: errors are grouped by a stable
fingerprint into triageable groups, and the dashboard's real-user-monitoring
(RUM) web-vitals beacons are persisted and charted per page.

## How it works

1. **Ingest.** `POST /api/v1/errors` accepts one event or a batch
   (`{ events: [...] }`, max 25) with `message`, `stack`, `url`, `level`,
   `source`, `release`, `environment`, `context`. It is a public beacon
   endpoint (the browser `ErrorReporter` has no credentials) — strictly
   validated, batch-capped and rate-limited per client IP on the public
   tier. The dashboard client ships uncaught exceptions and unhandled
   rejections automatically (`components/ErrorReporter.tsx`, mounted in
   `app/layout.tsx`, capped at 10 reports per page load).
2. **Fingerprinted grouping.** `lib/error-inbox.ts` reduces each event to a
   40-hex-char fingerprint: SHA-256 over (level, normalized message, top app
   stack frame, page path). Normalization strips the volatile bits — quoted
   strings, hex addresses/hashes, UUIDs and numbers — so "timeout after
   5021ms" and "timeout after 7310ms" land in one group. Groups track
   `event_count`, `first_seen_at` / `last_seen_at` and the latest sample
   message/culprit.
3. **Triage.** Groups are `open`, `resolved` or `ignored`
   (`PATCH /api/v1/errors/{fingerprint}`, auth required). A new event on a
   resolved group re-opens it (regression); ignored groups stay ignored but
   keep counting.
4. **RUM.** The web-vitals beacons the dashboard already shipped to
   `POST /api/v1/rum` (#141, previously log-only) are now also persisted to
   `skynet.rum_events` — best-effort, the beacon still returns 204 on any
   storage failure. `GET /api/v1/rum?hours=24` aggregates p50/p75/p95 and
   good/needs-improvement/poor counts per page + metric.
5. **Dashboard.** `/errors` shows the RUM panel (per-page vitals at p75
   against the core-web-vitals "good" thresholds) above the inbox, with
   status/level filters, expandable event detail and triage actions.

## Storage (migration 184)

- `skynet.error_groups` — one row per fingerprint (unique index): title,
  sample message, culprit frame, level, source, status, counters and
  first/last-seen timestamps.
- `skynet.error_events` — individual occurrences, `ON DELETE CASCADE` from
  their group; newest-first index per group.
- `skynet.rum_events` — one row per web-vitals beacon: page, metric
  (`CLS|FCP|FID|INP|LCP|TTFB`), value, rating, session id, user agent;
  indexed (page, metric, occurred_at) for windowed aggregation.

## Degradation contract

When migration 184 has not been applied, ingest returns success without
persisting, reads return empty results with `table_missing: true`, and the
/errors page shows a "migration pending" state instead of a misleading empty
inbox. The beacon paths never error the client.

## Privacy posture

Group listings are public dashboard reads, but stack traces are only
returned to authenticated callers on the group-detail route (same
optional-auth posture as `/api/v1/issues`, #486). RUM events carry no user
identity — a random per-tab session id, the page path and the user agent.
