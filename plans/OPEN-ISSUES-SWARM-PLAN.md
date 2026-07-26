# Open Issues Max-Swarm Execution Plan

Date: 2026-07-26
Scope: All open issues in XDCIndia/SkyNet (200 total)

## Summary

- **Total open issues**: 200
- **Roadmap / type:feature**: ~150 (75%)
- **Bugs / security / tech-debt**: ~50 (25%)

## Priority Tiers

### Tier 0 — Critical Security (Immediate)
These are unauthenticated RCE, auth bypass, secret leakage, and critical auth gaps. They should be fixed before any roadmap work.

| Count | Issues |
|-------|--------|
| 8 | #442, #443, #444, #445, #446, #457, #459, #190 |

**Swarm strategy**: One dedicated agent per issue. Security fixes are isolated and high-risk — no batching. Each agent must add/adjust tests and verify no regression.

### Tier 1 — High Bugs & Infra (Next)
Data corruption, broken deploys, dangerous scripts, auth on sensitive endpoints.

| Count | Issues |
|-------|--------|
| 14 | #448, #449, #450, #451, #452, #453, #454, #455, #456, #461, #462, #160, #167, #354 |

**Swarm strategy**: 2–3 agents per batch (5–6 batches). Each agent gets 2–3 related issues. Run tests after each batch.

### Tier 2 — Medium Bugs & Dashboard Fixes
Frontend bugs, hydration, WS reconnect, fetch races, CORS/CSP, pg pool safety.

| Count | Issues |
|-------|--------|
| 16 | #347, #348, #349, #350, #352, #353, #355, #356, #360–#370, #375, #377–#408, #410, #418–#420 |

**Swarm strategy**: 4 agents per batch (4 batches). Group by subsystem: API routes, v2 pages, WS server, migrations.

### Tier 3 — Schema / Migration Debt
Missing tables, schema mismatches, legacy engine references.

| Count | Issues |
|-------|--------|
| 12 | #360, #361, #362, #363, #364, #365, #366, #367, #368, #369, #370, #353 |

**Swarm strategy**: 2 agents. One writes migrations, one updates the app code that reads the new schema.

### Tier 4 — Roadmap Features (Design-First)
Large product initiatives requiring design docs before code.

| Count | Issues |
|-------|--------|
| ~150 | #425–#436, #495, #600, #636, #645–#761 |

**Swarm strategy**: Do NOT code. One agent per epic to produce a design doc, acceptance criteria, and implementation breakdown. Close or defer with a comment if the epic is superseded.

## Max-Swarm Execution Model

### Phase 1 — Security Lockdown (8 agents)
- Agent 1: #442 RCE via shell injection
- Agent 2: #443 Node API-key theft
- Agent 3: #444 WS auth bypass + JWT secret
- Agent 4: #445 Hardcoded secrets
- Agent 5: #446 Missing auth on sensitive endpoints
- Agent 6: #457 v2 unauthenticated control plane
- Agent 7: #459 CORS/CSP misconfig
- Agent 8: #190 Rotate exposed secrets

**Success gate**: `npm test` green; `npm run build` exit 0; no new `TODO`/`FIXME` in security paths.

### Phase 2 — Stability & Bugs (6 agents, 3 batches)
Batch 2a: #448, #449, #450
Batch 2b: #451, #452, #453, #454
Batch 2c: #455, #456, #461, #462, #160, #167, #354

**Success gate**: Full vitest green; migration-smoke passes.

### Phase 3 — Dashboard & Frontend (4 agents, 4 batches)
Batch 3a: API routes & auth middleware
Batch 3b: v2 pages error handling + fetch races
Batch 3c: WS server + hydration + PWA
Batch 3d: Build/tooling + lockfiles + webpack

### Phase 4 — Schema Consolidation (2 agents)
Agent A: Add missing tables (#365–#370) and update schema.sql
Agent B: Fix legacy engine references (#360–#363) and add ORM validation (#370)

### Phase 5 — Roadmap Triage (as many agents as epics)
For each roadmap issue, run one agent to answer:
1. Is this still relevant after 2026-H1 changes?
2. Is it blocked by an unresolved Tier 0–4 issue?
3. What is the minimal design doc (1 page) needed before coding?

Then either:
- Mark `status:design-needed` and unassign from swarm
- Mark `status:obsolete` and close with reason
- Mark `status:ready-for-impl` only if it is truly a small, isolated feature

## Agent Assignment Table

| Phase | Agents | Batch Size | Est. Duration |
|-------|--------|-----------|---------------|
| 1 Security | 8 | 1 issue/agent | 1–2 days |
| 2 High Bugs | 6 | 2–4 issues/agent | 2–3 days |
| 3 Frontend | 4 | 8–12 issues/agent | 3–4 days |
| 4 Schema | 2 | 6 issues/agent | 2 days |
| 5 Roadmap Triage | ~30 | 5 epics/agent | 1 week |

## Validation Checklist (per issue)
- [ ] Code change lands on a feature branch
- [ ] `npm test` passes
- [ ] `npm run build` passes
- [ ] Migration (if any) is idempotent and recorded in `schema_migrations`
- [ ] Live link validation on https://skynet.xdcindia.com (if user-visible)
- [ ] Issue comment with what changed + how validated
- [ ] Close issue only after deploy

## Notes
- Do NOT batch security fixes; isolate blast radius.
- Do NOT code roadmap features before Tier 0–4 are done.
- Use the existing `dashboard/scripts/` utilities for smoke tests.
- After each phase, re-run the open-issue list to avoid scope creep.
