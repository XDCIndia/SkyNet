# 06 — Success Metrics

How we'll know the hardening worked. Each metric has a today value (best
estimate from code/audit, marked `est.` when not measured) and a target.

## Security

| Metric | Today | 30-day target | How measured |
|---|---|---|---|
| P0 open loopholes | 12 | 0 | `04-loophole-register.md` |
| Routes with explicit auth check | ~60% (est.) | 100% of state-changing routes | grep-driven audit script |
| Outbound `fetch()` calls behind URL validator | 0 | 100% | grep against `lib/url-validate.ts` import |
| Secrets in source / git history | 6+ historical (rotated post-PR #151) | 0 + monthly rotation runbook ack | `gitleaks` CI step |
| `execSync` calls with template strings | 5 in one file | 0 | ESLint rule |

## Reliability

| Metric | Today | 60-day target | How measured |
|---|---|---|---|
| /api/v1/network/health p99 | unknown | < 200 ms | Prom histogram |
| Heartbeat write p99 | unknown | < 100 ms | Prom histogram |
| Circuit-breaker false-positives (open without DB-actually-down) | unknown | < 1 / week | Sentry / log query |
| Background-job silent failures | unknown (.catch(() => {})) | 0 (every catch logs + Sentry) | `grep -rn 'catch.*{}' dashboard/` |
| WS broadcast drops > 100 ms | unknown | < 0.5% of broadcasts | new metric, emit from `ws-server.ts` |

## Performance

| Metric | Today | 60-day target | How measured |
|---|---|---|---|
| LCP (homepage, cold) | unknown | < 2.5 s @ p75 | web-vitals → server RUM |
| JS bundle (chunks total) | ~5.8 MB pre-PR #151, est. ~5.3 MB after | < 3 MB | `size-limit` in CI |
| `/api/v1/fleet/status` p95 with 1k nodes | unknown | < 300 ms | k6 baseline |
| WS concurrent connections sustained | unknown (no cap) | 1000 / instance, capped explicitly | load test |

## UX

| Metric | Today | 90-day target | How measured |
|---|---|---|---|
| Time-to-first-value (clone → see real data) | ~30 min (estimated from the agent's onboarding audit; multiple blockers) | < 10 min | Manual fresh-clone trial each quarter |
| Empty-state screens with a CTA | 0 measured | 100% of primary pages | Grep components for `<EmptyState>` |
| Accessible per axe-core | unknown (≥10 known violations in #111–#120) | 0 `critical` / 0 `serious` | `@axe-core/playwright` in CI (issue #149) |
| Mobile (320 px) critical flows pass | unknown | All of register / view alerts / ack | Manual smoke per release |

## Business / moat

| Metric | Today | 90-day target | How |
|---|---|---|---|
| Incidents that became GH issues automatically | known by query against `skynet.issues.github_issue_url IS NOT NULL` | ≥ 50% of P1+ | DB query |
| Incidents with `solution_code` applied via dashboard | 0 (one-click apply not built) | 5 + | DB query |
| Operators using SkyNet for ≥ 1 node | unknown | ≥ 20 | Heartbeat-by-source-IP unique count |

## Operational

| Metric | Today | 30-day target | How |
|---|---|---|---|
| PRs gated by full CI (lint + type + test + a11y + size-limit) | partial (lint+test+type) | full pipeline mandatory | `.github/workflows/ci.yml` + branch protection |
| Avg time-to-merge for a one-file fix | unknown | < 2 days | `gh pr list --state closed --json mergedAt,createdAt` |
| Open issues with no label after 7 days | unknown | 0 | scheduled action that pings unlabelled issues |

## Method

Measurements are gathered by:
- A scheduled GH Action that snapshots key metrics weekly into
  `docs/metrics-snapshots/YYYY-MM-DD.md`.
- An optional Grafana board fed by Prometheus once we ship issue #142.
- Quarterly manual reviews of UX / mobile / a11y.

Any metric whose "Today" is `unknown` must be measured at least once before
its target is enforced.
