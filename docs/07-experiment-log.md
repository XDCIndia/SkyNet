# 07 — Experiment Log

Autonomous improvement iterations following the karpathy/autoresearch pattern:
one scope, one metric, one hypothesis, measured before/after, kept or
discarded with reason.

## Metrics matrix (the only metric per category — don't add more)

| Category | Primary metric | Direction | Today |
|---|---|---|---|
| perf | p99 latency on `/api/v1/fleet/status` (ms) | ↓ | unmeasured |
| reliability | error rate over rolling 1k requests | ↓ | unmeasured |
| security | open P0+P1 in `04-loophole-register.md` | ↓ | 24 |
| quality | TypeScript error count (`npm run type-check`) | ↓ | **22** |
| bundle | JS bundle size (kB gzip) | ↓ | unmeasured |
| DX | time-to-first-passing-test for new dev (min) | ↓ | unmeasured |
| a11y | Lighthouse a11y score (homepage) | ↑ | unmeasured |
| cost | $ / 1k requests | ↓ | unmeasured |

## Exit conditions per metric

5 consecutive iterations with no improvement above noise floor (defined per
metric — for TS errors, "noise floor" = 0; for latency, "noise floor" = 5%)
AND next 3 hypotheses are "tried" or "low EV". Then pivot to the next
metric.

## Iterations

| # | ts | scope | hypothesis | metric_before | metric_after | kept? | notes |
|---|---|---|---|---|---|---|---|
| 1 | 2026-05-24 | `lib/auth.ts`, `ws-server.ts`, `incidents/github/route.ts` | Fixing S-01, S-02, S-04 reduces open-P0+P1 count and does not regress TS errors. New auth tests pass. | sec: 27 open P0+P1; quality: 22 TS errors; new auth tests: 0 | sec: 24 open P0+P1 (-3); quality: 22 TS errors (no change); auth tests: 5/5 pass | ✅ kept (PR #152) | Type-check went 22 → 23 briefly when `JWT_SECRET` became `string \| undefined`; fixed with a narrow guard at `verify()` call site. Final: 22. |
| 2 | 2026-05-24 | radar feed + Phase 1.5 gap audit | Surfaces I skipped last turn (Go agent, Python ML, CSRF, mobile) hide ≥3 more P1 findings. | known P1: 9 | found 3 more P1 (Go SSRF on endpoint flag; CSRF missing-Origin bypass; CSRF subdomain match) + 4 P2/P3 | ✅ kept (added to `04-loophole-register.md`) | Confirms the prior turn's honesty about coverage gaps. The CSRF missing-Origin bypass is particularly material — it means CSRF as configured does not protect curl / mobile clients. |
| 3 | 2026-05-24 | `app/api/gateway/[[...path]]/route.ts` + `lib/rate-limiter.ts` | One PR that swaps `auth.userId → auth.nodeId`, adds `RateLimitError.retryAfter`, and propagates handler signatures `(req, _context)`→`Promise<NextResponse>` reduces the TS error count without breaking tests. | quality: 22 TS errors; vitest: 37/42 | quality: **15 TS errors (-7, -32%)**; vitest: 37/42 (unchanged) | ✅ kept | Single coherent scope (gateway route + the one helper it uses). Verified by also retyping `gatewayHandler`/`routeRequest` to `Promise<NextResponse>` so the type flowed through. One latent error remains at line 135 — out of scope, queued. |

## Discarded experiments

None yet this session. Discarded attempts will be logged here with reason
("hypothesis invalidated", "ran out of budget", "metric noise floor"), so
future iterations don't repeat them.

## What's queued next (highest-leverage hypotheses)

1. **C-04 WS backpressure** — `client.send(payload, cb)` with `cb` checking
   `err` and closing the client. Expected: zero memory bloat under slow-client
   simulation; new `skynet_ws_clients_dropped_total` metric appears.
2. **C-01 register race** — `INSERT … ON CONFLICT (name) DO UPDATE …`.
   Expected: 50 concurrent same-name registrations return 50× 201 with one
   row in DB (vs current intermittent 500s).
3. **D-01 CHECK constraints** — migration 091. Expected: malicious `severity
   = 'foo'` insert raises CHECK violation.

## Reproducing an iteration

```bash
# Before
START_TS=$(date -u +%FT%TZ)
TS_ERRORS_BEFORE=$(cd dashboard && npm run type-check 2>&1 | grep -cE "error TS")
P0P1_BEFORE=$(grep -E "^\| [SCDO]-..* \| \*\*P[01]\*\*" docs/04-loophole-register.md | wc -l | tr -d ' ')

# Change. One file. Reviewable diff.

# After
TS_ERRORS_AFTER=$(cd dashboard && npm run type-check 2>&1 | grep -cE "error TS")
P0P1_AFTER=$(grep -E "^\| [SCDO]-..* \| \*\*P[01]\*\*" docs/04-loophole-register.md | wc -l | tr -d ' ')
END_TS=$(date -u +%FT%TZ)

echo "iteration: scope=… hypothesis=… ts_before=$TS_ERRORS_BEFORE ts_after=$TS_ERRORS_AFTER p0p1_before=$P0P1_BEFORE p0p1_after=$P0P1_AFTER kept=…"
```

The harness is intentionally one-liner-able so an autonomous loop can drive
it. Each iteration appends one row to the table above.
