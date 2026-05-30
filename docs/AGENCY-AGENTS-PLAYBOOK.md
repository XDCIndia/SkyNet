# Agency-Agents Audit Playbook

---

## Single migration path (Sprint 7 Day 1 — PR closes #145 #249 #132 #268)

**One command, one directory, one convention.** Do not use `db:init`.

### Adding a new migration

```bash
# Create the file pair
npm run db:migrate -- create my_feature_name
# Produces:
#   dashboard/migrations/NNN_my_feature_name.up.sql
#   dashboard/migrations/NNN_my_feature_name.down.sql
```

Fill in the SQL, then apply:

```bash
npm run db:migrate           # apply all pending
npm run db:migrate:status    # inspect ledger
npm run db:migrate:down      # rollback one step
npm run db:migrate -- up --dry-run   # preview without applying
```

### Naming convention

Every migration file MUST match `NNN_description.(up|down).sql`:

- `NNN` — zero-padded three-digit sequence number (e.g. `022`)
- `description` — snake_case summary (e.g. `add_alert_channel_type`)
- Extension — `.up.sql` for forward, `.down.sql` for rollback

**NEVER** create a bare `NNN_description.sql` file — the runner blocks on startup if it
finds one and will print an error telling you to rename it.

### Fresh DB setup

```bash
# Drop and recreate (docker dev only)
docker compose down -v && docker compose up -d skynet-postgres
# Apply all migrations from scratch
npm run db:migrate
```

### Recovery from the old db:init path

If a DB was initialised with the deprecated `db:init` command, `schema_migrations` will be
empty even though schema objects exist. The runner detects this and refuses to run.

```bash
# 1. Find the last migration already in the DB (match tables/columns you can see)
#    e.g. if restart_history_table exists, that is migration 019
# 2. Stamp the ledger without re-running SQL
npm run db:migrate:baseline 19
# 3. Apply only the delta
npm run db:migrate
```

### PR auto-close: verb on every issue

GitHub's auto-close only fires when the verb appears before each issue number.
Use this form in every PR body:

```
Closes #A, closes #B, closes #C
```

Not: `Closes #A, #B, #C` (only closes #A).

---

Reusable workflow for running multi-persona codebase audits against any
project, modelled on the [msitarzewski/agency-agents](https://github.com/msitarzewski/agency-agents)
pattern and battle-tested across Rounds 1 and 2 of the SkyNet campaign
(METAs #150 and #237; reports in `docs/REVIEW-*.md`).

A single run produces ~30–40 actionable findings filed as GitHub issues,
deduplicated against existing work, plus a single roadmap doc with a
3-sprint sequencing plan. End-to-end wall-clock: ~90 minutes (the four
sub-agents run concurrently).

---

## TL;DR

1. Build a dedup index from the existing issue list.
2. Dispatch four specialist sub-agents in parallel — each finds 5–8 NEW
   issues with file:line evidence and self-dedups against the index.
3. Synthesize across agents (root causes often surface in two reports
   from different angles — merge).
4. File P0s individually, fold P1/P2s into a META checklist.
5. Push a roadmap doc capturing methodology, full table, sequencing,
   blocked-by graph, and definition-of-done.

---

## Prerequisites

- `gh` CLI authenticated to the target repo
- `git` working tree on the target repo's main branch (clean)
- For UX / a11y agents: a running local instance with seed data
  + the [gstack](.claude/skills/gstack/) headless-browser binary
  (one-time `./setup` in the skill directory)
- For Database Optimizer: shell access to the live DB
  (`docker exec`, `psql`, etc.)
- About 90 minutes of agent wall-clock time

---

## Orchestrator prompt (paste first)

> You're running an Agency-Agents-style code review on `{{REPO}}`.
> Goal: 30–40 actionable findings filed as GitHub issues, deduped
> against what already exists, plus a single roadmap doc with a
> 3-sprint sequencing plan.
>
> Steps:
>
> 1. **Build the dedup index** — run
>    `gh issue list --state open --limit 200 --json number,title,labels`.
>    Group by label. You'll cross-reference every agent finding against
>    this so we don't refile what's already tracked.
> 2. **Dispatch four sub-agents in parallel** (single Agent tool call,
>    four blocks, `run_in_background: true`). Each persona has a
>    separate, focused brief — see the four templates below. **Each
>    agent self-dedupes against the index from step 1.**
> 3. **Wait for all four notifications.** Do not poll. While waiting,
>    build context: file counts, test count, TS error baseline, recent
>    merged-PR list. Don't touch what the agents are touching.
> 4. **Synthesize.** Cross-agent dedup (the same root cause often shows
>    up in two reports from different angles — merge). For each
>    surviving finding, decide: file individually, fold into META
>    checklist, or extend an existing issue.
> 5. **File the issues** — every P0 individually, the most impactful
>    3–5 P1s individually, the rest in a single META checklist.
> 6. **Write the roadmap** as `docs/REVIEW-{{DATE}}.md`: methodology,
>    full findings table, P0/P1/P2 sections with file:line evidence,
>    3-sprint sequencing, blocked-by graph, definition-of-done. Push
>    as a PR.

---

## Sub-agent briefs

Send all four in a single `Agent` tool call with separate blocks and
`run_in_background: true`. Each starts fresh — the brief must be
self-contained.

### Agent 1 — Code Reviewer

- `subagent_type`: `Code Reviewer` (or `general-purpose` if unavailable)
- `model`: `sonnet`

> You're doing a focused code review of `{{REPO}}`. The last ~`{{N}}`
> merged PRs are at `{{URL_OR_OUTPUT}}` — pay attention to what they
> touched.
>
> Find 5–8 **NEW** code-quality issues NOT already covered by
> `gh issue list --state open` (run that first). Categories:
>
> 1. **Recently-merged migrations** — idempotent? Will a fresh DB apply
>    them in order? Naming consistent with the runner's glob?
> 2. **Route handler consistency** — auth patterns vary (`withErrorHandling`
>    used in some, not others). `?? undefined` vs `|| undefined` shapes.
>    Inconsistent error responses.
> 3. **Test coverage** — what important paths are unmocked, untested,
>    or have skipped assertions?
> 4. **SQL safety** — any template-literal interpolation of values into
>    queries? `WHERE x = ${val}` shapes are exploitable if `val` is
>    user-controlled or DB-sourced.
> 5. **Error handling** — `logger.error('msg', { err })` shapes
>    serialize Error objects as `{}`. Look for sites that lose the
>    actual message.
> 6. **Type-vs-runtime mismatches** — JSONB columns rendered as strings
>    in React, optional chains that don't actually guard the full
>    expression, etc. Schema changes often outpace TypeScript types.
>
> Constraints:
> - Each finding: severity (P0/P1/P2), one-line title, file:line, ≤1-sentence fix
> - Output as a markdown list, no preamble
> - Quality over quantity — 5–8 only
> - Don't dup the existing-issues list

### Agent 2 — UX Researcher

- `subagent_type`: `UX Researcher` (or `general-purpose`)
- `model`: `sonnet`

> You're doing a UX audit of the running `{{APP_NAME}}` at
> `{{LIVE_URL}}`. The app is up with seed data.
>
> Headless browser is available:
> ```bash
> B={{PATH_TO_gstack/browse/dist/browse}}
> $B goto {{LIVE_URL}}/<path>
> $B text             # extract visible text
> $B screenshot /tmp/x.png
> $B snapshot -i      # interactive elements with refs
> $B console          # JS errors
> $B network          # 4xx/5xx
> ```
>
> Walk through `{{N}}` user journeys as a brand-new `{{PERSONA}}`
> (e.g. "operator who just installed their first node"). For each
> journey:
> - 1-line summary of what worked
> - 2–3 specific friction points (with screenshot path or quoted UI text)
> - Severity (P0 blocks the user / P1 high friction / P2 polish)
> - File path + 1-sentence fix per friction
>
> Constraints:
> - Use the headless browser. Real screen pixels matter — don't just read source.
> - Don't duplicate existing issues with the `ux` or `enhancement` label.
> - Single markdown report, ≤50 lines.

### Agent 3 — Accessibility Auditor

- `subagent_type`: `Accessibility Auditor` (or `general-purpose`)
- `model`: `sonnet`

> WCAG 2.2 AA audit of `{{LIVE_URL}}`. The prior a11y campaign covered
> the codebase as of `{{PRIOR_DATE}}`; review what's changed since.
>
> ```bash
> B={{PATH_TO_gstack/browse/dist/browse}}
> $B goto {{LIVE_URL}}/<path>
> $B accessibility   # ARIA tree
> $B snapshot -i     # interactive elements
> $B js "fetch('https://cdn.jsdelivr.net/npm/axe-core@4/axe.min.js').then(r=>r.text()).then(eval).then(()=>axe.run())"
> ```
>
> Pages to audit (focus on what changed):
> `{{LIST_OF_RECENTLY_TOUCHED_ROUTES}}`
>
> For each page, find WCAG 2.2 AA violations:
> - Color contrast (≥4.5:1 text, ≥3:1 UI components)
> - Keyboard reachability + focus indicators
> - ARIA correctness (labels, roles, live regions, tab patterns)
> - Semantic HTML (heading hierarchy, buttons-vs-divs)
> - Form labels / errors associated with inputs
> - Touch target ≥44×44
> - Viewport zoom not disabled
>
> Constraints:
> - 5–8 findings total. Each: WCAG criterion (e.g. 1.4.3), severity,
>   title, page + selector, 1-sentence fix.
> - Skip anything in `gh issue list --label accessibility --state open`.
> - Markdown list, no preamble.

### Agent 4 — Database Optimizer

- `subagent_type`: `Database Optimizer` (or `general-purpose`)
- `model`: `sonnet`

> You're auditing the `{{DB_NAME}}` schema. Direct access:
> ```bash
> {{DB_CONNECTION_COMMAND}} -c "<sql>"
> ```
>
> Look for 5–8 issues:
>
> 1. **Schema-vs-migrations drift** — columns in production but missing
>    from the canonical schema file. A fresh `db:init` should produce
>    a working DB; verify it does.
> 2. **Duplicate / dead columns** — multiple migrations adding sibling
>    columns (e.g. `epoch_number` AND `consensus_epoch` on the same
>    table). Pick one, deprecate the other.
> 3. **Missing indexes** on hot-path query patterns —
>    `WHERE foo = $1 AND bar > NOW() - INTERVAL '5m'` shapes need
>    composite indexes.
> 4. **N+1 / wide scans** — `SELECT *` over time-series tables, missing
>    LIMIT, missing time bounds.
> 5. **FK shape mismatches** — joining UUID columns to BIGINT, or to
>    columns that semantically reference a different table.
> 6. **Data retention** — does any table grow forever? Is the cleanup
>    function actually scheduled?
> 7. **Migration runner gaps** — does the runner pick up every file in
>    the migrations dir? Run a diff between filenames and applied
>    migrations.
>
> Constraints:
> - Each finding: severity, title, evidence (SQL output or file:line),
>   1-sentence fix.
> - Don't dup existing tracked issues.
> - Markdown list only.

---

## Synthesis (orchestrator, after all four return)

1. **Cross-agent dedup** — the same root cause often appears in two
   reports from different angles; merge into one finding with both
   angles in the body.
2. **Cross-existing-issue dedup** — every finding is either NEW, an
   extension of an existing issue (note in body), or a duplicate (drop).
3. **File P0s individually** with the issue template below.
4. **File the 3–5 most impactful P1s individually.**
5. **Roll up the rest into a META issue** as a checklist.
6. **Write `docs/REVIEW-{{DATE}}.md`** with: TL;DR, methodology, full
   table, P0/P1/P2 sections with file:line, 3-sprint sequencing,
   blocked-by graph, definition-of-done.
7. **Open one PR for the docs commit.** META and individual issues
   are filed via `gh issue create`.

---

## Issue template

**Title:** `[{{LABEL}}] {{ONE-LINE SUMMARY}}`

**Labels:** topical (e.g. `type:security`, `bug`, `ux`), severity
(`priority:p0`/`p1`/`p2`), plus `agency-agents`.

**Body:**

- **Surfaced by:** Agency-Agents Round `{{N}}` — `{{PERSONA}}` (Finding #`{{X}}`)
- **What's broken:** plain English, 1–2 paragraphs
- **Evidence:** ` ``` `file:line` ``` ` or SQL output
- **Why it matters:** business impact in one sentence
- **Fix:** code/SQL block with the minimal change
- **Acceptance:** 2–4 concrete checks, including a test if applicable
- **Coordinates with:** any blocked-by relationships

---

## META template

Mirror the format at [SkyNet#237](https://github.com/XDCIndia/SkyNet/issues/237).
Sections:

- Personas & counts table
- **P0 — Ship-blockers** (checkboxes linking to issues)
- **P1 — High-impact** with (filed individually) and (backlog) sub-sections
- **P2 — Polish** (checklist, not individually filed)
- **Blocked-by graph** (ascii or list)
- **3-sprint sequencing recommendation**
- **Definition of done**

---

## Customizing the personas

Replace the four defaults for non-standard codebases:

| Codebase shape | Persona swap |
|---|---|
| Game engine | Game Designer + Technical Artist + Level Designer + Performance Benchmarker |
| API-only service | Code Reviewer + API Tester + Security Engineer + Database Optimizer |
| Marketing site | UX Researcher + Accessibility Auditor + SEO Specialist + Performance Benchmarker |
| CLI tool | Code Reviewer + Developer Advocate (docs) + Codebase Onboarding Engineer + Test Results Analyzer |
| Mobile app | Mobile App Builder + Accessibility Auditor + Performance Benchmarker + Backend Architect |
| ML / data pipeline | Data Engineer + Model QA Specialist + AI Data Remediation Engineer + Database Optimizer |

Pick four personas that map to the four most important quality axes
for the specific project. **Keep the count at four** — fewer than three
leaves gaps, more than five dilutes synthesis quality.

---

## Why this works — meta-lessons from the SkyNet runs

1. **The four-persona rule matters.** Four was tractable; eight makes
   the synthesis dedup explode and the META becomes unreadable. Two
   leaves whole categories uncovered. Four is the sweet spot.

2. **Self-dedup beats post-hoc dedup.** Every brief above includes
   "deduplicate against `gh issue list --state open`" as an explicit
   instruction. That cut synthesis work roughly in half — 40 raw
   findings → ~36 net-new instead of having to manually dedup ~80.

3. **One PR for docs, one issue per P0, one META for the rest.** Filing
   40 issues clutters the project. The pattern that worked on SkyNet:
   ~7 individual P0 issues + ~4 individual high-leverage P1 issues +
   1 META with checklist + 1 roadmap PR = 13 GitHub artifacts for 40
   findings. A human can review the META + PR in under 20 minutes.

4. **Use `isolation: "worktree"` for parallel implementation agents.**
   When dispatching multiple agents that each modify code in parallel,
   *always* set `isolation: "worktree"` on every `Agent` call.

   ```ts
   Agent({
     description: "...",
     subagent_type: "general-purpose",
     model: "sonnet",
     run_in_background: true,
     isolation: "worktree",      // ← critical for parallel writes
     prompt: "...",
   })
   ```

   Without it, all agents share the same git working tree and each
   agent's `git add` sweeps in sibling agents' uncommitted changes —
   every PR ends up containing the union of all in-flight edits.
   In Sprint 1 on SkyNet, 2 of 4 implementation PRs had to be closed
   and rebuilt because they'd each picked up the other three agents'
   files plus stray local artifacts (a freshly-installed gstack skill
   directory). With `isolation: "worktree"` each agent works in its
   own `/tmp/claude-worktree-…/` on its own branch, can't see
   siblings, and the harness cleans up the worktree when the agent
   exits with no changes.

   The audit/discovery phase (Phase 2 above) does NOT need worktrees
   — those agents read but don't write. Worktrees matter only for
   Phase 5/6 (implementation agents fixing multiple issues in parallel).

---

*Pattern reference: rounds 1 and 2 on this codebase are tracked at
[#150](https://github.com/XDCIndia/SkyNet/issues/150) and
[#237](https://github.com/XDCIndia/SkyNet/issues/237) respectively.
The reports in `docs/REVIEW-*.md` are the canonical artifacts.*
