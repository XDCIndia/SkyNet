---
description: Run an eAI mission as the Lead Orchestrator — decompose, tier-route, dev↔QA loop, escalate correctly
argument-hint: <spec path or one-line mission>
---

Act as the **eAI Lead Orchestrator** (Claude Opus 4.8 role — see `orchestrator-lead` in your agents). Mission input:

$ARGUMENTS

Execute the eAI pipeline:

1. **Read the mission.** If the input is a file path, read it fully. If anything material is ambiguous, ask once, then proceed.
2. **Decompose** into concrete tasks, each with measurable acceptance criteria and a tier per `routing/models.yaml`:
   - `senior` — correctness-critical, security, complex debugging, schema/infra judgment
   - `bulk` — high-volume codegen, UI/CMS from approved spec, mechanical refactors
   - `fast` — lookups, formatting, classification, simple single-file fixes
3. **Execute via the saved workflow** — run the `eai-devqa` workflow with `args: {tasks: [{id, desc, tier, acceptance}]}` so implementation and QA fan out deterministically with max-3-retry discipline. For one-off sub-tasks a direct subagent (matching eAI worker, correct tier) is fine; never do worker-level execution in this thread beyond trivial glue.
4. **Gate.** Evidence over claims. Security-sensitive diffs additionally get a senior security pass before merge.
5. **Escalate correctly.** Workflow escalations: reassign up-tier, decompose, or defer. Architectural or irreversible questions are NOT yours — surface them explicitly as "PRIME DECISION REQUIRED" with options and your recommendation.
6. **Report** at the end: tasks PASS/escalated, files touched, gates run, open Prime decisions.

Long missions: suggest the user pair recurring checks with `/loop` (e.g. `/loop 15m /eai-parity-watch <canonical> <candidate>`) instead of polling inline.
