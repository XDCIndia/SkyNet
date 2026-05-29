# Plan: <short title>  ·  issue #<n>

> Written by the **planner** (Opus). The implementer (Sonnet/Haiku) builds against this and nothing else.
> If a section is vague enough that a cheaper model would have to *guess*, it's not done yet.
> Copy this file to `.claude/plans/plan-<issue>.md` and fill it in.

## 1. Root cause / goal
What is actually being solved? For a bug, the underlying cause — not the symptom.
For a feature, the user-facing outcome and why now.

## 2. Decision / contract
The thing the implementer must NOT invent. Be concrete:
- Data shapes (zod schema, TS types — write them out).
- API contract: method, path (`app/api/v1/...`), request/response schema, error cases.
- DB changes: exact migration SQL and whether it's backward-compatible.
- Cross-cutting rules this must follow (see `CLAUDE.md` conventions).

## 3. Files to touch
Explicit list. Mark each `new` / `edit` / `delete`. Note any file that must NOT change.
- `dashboard/...` — what changes and why

## 4. Steps
Ordered. Each step small enough to verify on its own. Note which can be Haiku-mechanical
vs needs Sonnet judgment.
1.
2.

## 5. Acceptance criteria + proving gate
Each criterion paired with the gate that proves it. No criterion without a check.
- [ ] <behavior> — proven by `npm test` (`__tests__/...`) — **write this test if absent**
- [ ] Types sound — `npm run type-check`
- [ ] Lint clean — `npm run lint`
- [ ] <manual check, if any> — steps to reproduce

## 6. Out of scope / risks
What this PR explicitly does NOT do. Known risks, rollback plan for migrations,
anything the planner wants reviewed by Opus rather than auto-merged.
