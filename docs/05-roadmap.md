# 05 — 30/60/90 Day Roadmap

Honest: this is what we'd ship to close the gap between "demos well" and
"production-safe". The roadmap assumes one engineer @ 70% capacity (because
context-switching exists) and uses the existing campaign issues as the
backlog.

## 30 days — stop the bleed

**Goal:** every P0 in the loophole register is closed.

- Week 1
  - Land **S-01 + S-02 + S-04** as one PR (auth fail-secure + JWT_SECRET
    no-fallback + execFile). Smallest, highest impact.
  - Land **C-04** (WS backpressure) and **D-02** (health check writes).
- Week 2
  - Land **S-03** (SSRF guard) — new `lib/url-validate.ts` + tests.
  - Land **C-01 + C-02 + C-03** (register race, heartbeat txn, bulk-delete
    batch) — one DB-only PR.
- Week 3
  - Land **O-01** (remove .env from git + rotation runbook + CI guard) and
    **O-02** (consolidate migrations).
  - Land **D-01** (CHECK constraints migration 091).
- Week 4
  - Hand-verify Phase 3 findings the agents reported but I did not hand-check
    (everything not marked **VERIFIED** in `04-loophole-register.md`).
  - One internal pen-test pass against the live deploy.

**Exit criteria.** Every P0 issue is closed or has an open PR. The
`docs/04-loophole-register.md` "Status" column says `closed` for all P0 rows.

## 60 days — production-shape

**Goal:** the app is safe to scale horizontally and observe.

- Move rate limiter to Redis (**S-08**).
- Hash API keys at rest (**S-07**).
- Idempotency middleware (**C-06**).
- Circuit breakers on outbound RPC / Telegram / SMTP (**D-03**).
- Sentry + minimal OpenTelemetry (**O-05**).
- CODEOWNERS + branch protection (**O-03**).
- Dependabot (**O-04**).
- IDOR fix (**S-05**) and heartbeat replay defence (**S-06**).
- Audit log wired into mutations (**D-04**).

**Exit criteria.** Every P1 issue is closed or has an open PR. We can
deploy two instances behind a load balancer and rate limits hold.

## 90 days — the moat

**Goal:** make the auto-issue → GitHub-fix pipeline real, because that is
the moat (see `docs/01-competitive-teardown.md` §6).

- Typed incidents with stable fingerprints (already partially present).
- Playbook library — start at 3 (sync-stall, fork-divergence, peer-count
  collapse), expand from operator telemetry.
- One-click "apply fix" UX on the dashboard, driven by `solution_code` in
  `skynet.issues`. Pre-flight + approve + run.
- Prometheus scrape endpoint that competitors can ingest. Counter-intuitive
  but the play is: be the *source* of XDC telemetry, not a closed silo.
- Pull the mobile app forward from Q3 to a usable v1 by end of 90 days —
  the on-call mobile experience is what wins ops users away from `journalctl`.

**Exit criteria.** Three of the 27 V1 redesign UI issues (#82, #83, #96–#107)
have shipped. The mobile app can ack incidents. The Prom endpoint is live.

## What we are NOT doing in 90 days

- Mobile push notifications (Q4).
- Multi-chain support (XDC-only is the wedge; resist for now).
- Custom user accounts / SSO (single-tenant per deploy; revisit when 5+
  ops teams ask).
- Public hosted SaaS (defer until self-hosted users prove the loop).
