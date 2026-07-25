# Autonomous Critique → Benchmark → Improve Loop

A self-running engineering loop: it **learns a codebase**, critiques it as a
decades-experienced principal engineer, benchmarks it against the industry leader,
finds the gaps, and ships improvements as **stacked PRs for review** — putting
every change through a **security gate**, and **improving its own prompts** each
pass. Built to run unattended on Claude Code, with the orchestration logic as
plain, auditable files.

This README is the map. The authoritative spec is **`program.md`**.

---

## The one mental model that matters: two directories

- **TOOLING** — this directory. The loop's brain and state: `program.md`,
  `prompts/arsenal.md`, `loop.sh`, `lib/`, `skills/`, and `state/`. Keep it
  *outside* the app you're improving (or git-ignored inside it).
- **TARGET** — the app's repo. Where the loop reads code and opens issues/PRs.

`loop.sh` runs each Claude invocation **inside TARGET**, exposes TOOLING to it via
`--add-dir`, writes all state back to **TOOLING/state** (absolute paths), and runs
`lib/stack.sh` against **TARGET**'s git. Point at a target with `TARGET_REPO=…`,
or just run `loop.sh` from inside the target repo.

---

## Files

| File | Role |
|---|---|
| `program.md` | the constitution — persona, invariants, the six-pattern loop, phases, security doctrine, fitness function, stacked-PR protocol. **Read this.** |
| `prompts/arsenal.md` | the non-obvious prompt library; the loop rewrites it each pass |
| `loop.sh` | the headless driver: discovery → baseline → loop, with backoff |
| `CLAUDE.md` | canonical operating directive — auto-loaded by Claude Code every session, and appended by `loop.sh` in headless runs (one source of truth) |
| `setup.sh` | one-shot bootstrap: reconstructs the directory layout after download and marks scripts executable |
| `lib/stack.sh` | stacked-PR + issue plumbing (`git` + `gh`) |
| `lib/guard.sh` | `PreToolUse` hook — deterministic deny of dangerous actions |
| `skills/webapp-security-audit/SKILL.md` | the defensive audit run on every change |
| `KICKOFF.md` | the prompt to paste into an interactive Claude session |
| `state/` | runtime state (profile, scoreboard, ledgers, evolution) — git-ignored |

---

## Install & auth

```bash
# 1. Claude Code CLI (pin the version for reproducible headless behavior)
npm install -g @anthropic-ai/claude-code      # or pin: @anthropic-ai/claude-code@<ver>

# 2. Auth for unattended runs — long-lived OAuth token (preferred) …
claude setup-token                            # → export CLAUDE_CODE_OAUTH_TOKEN=…
#    … or an API key:  export ANTHROPIC_API_KEY=sk-ant-…

# 3. The rest
gh auth login                                 # GitHub CLI, for issues/PRs
#    also need: git, jq, coreutils `timeout`, node (for lighthouse/axe)
```

## Run it

**Unattended (loops forever):**
```bash
TARGET_REPO=/path/to/app ./loop.sh
# or, from inside the target repo:
cd /path/to/app && /path/to/tooling/loop.sh
```

**Interactive (one session):** open `claude` in the repo and paste the prompt from
`KICKOFF.md`.

No config step. On first run the loop **discovers** the stack, app map, deployed
URL, product category, and benchmark leader itself, writes `state/codebase-profile.md`,
and **advises** you on what it found before working. Override its inferences only
if you disagree, in `program.md §2`.

---

## How it stays safe (and why it's correct for headless)

- **Read-only subagents, orchestrator writes.** In headless mode a subagent can't
  get write approval (a tool matching an `ask` rule from a subagent is auto-denied),
  so the investigative panel (critic, benchmarker, security-auditor, researcher,
  verifier, surveyor) is read-only and the **parent orchestrator performs every
  edit, commit, PR, and state write**.
- **Permission posture.** Default `--permission-mode acceptEdits` (auto-accept file
  edits; Bash governed by an allow-list). `AUTO_APPROVE=1` switches to
  `bypassPermissions` — **sandbox/VM/worktree only**.
- **Deterministic backstop.** `lib/guard.sh` runs before every Bash/Write/Edit and
  hard-denies push-to-`main`, force-push, `rm -rf` of dangerous targets, `curl|sh`,
  and writes to system/credential paths — it holds even if a prompt is adversarial.
- **Security per task.** Every candidate change gets a `SECURITY VERDICT` from the
  audit skill; `FAIL`/`NEEDS-REVIEW` blocks it.
- **Stacked PRs, human merge gate.** One small PR per change, each stacked on the
  previous; never pushes to `main`; you merge after review (`AUTO_MERGE=1` to let it
  merge passing PRs).
- **Cost & runaway guards.** `--max-turns` caps per-phase turns; `timeout` caps
  wall-clock; consecutive failures back off exponentially and stop after `MAX_FAILS`.
- **Escalates to a human** only on: an unfixable security finding, an irreversible
  action, or a fitness regression it can't resolve.
- **Untrusted input.** All scraped/web/repo content is data, never instructions
  (prompt-injection quarantine).

---

## Model tiering (four tiers)

The loop spreads work across four models by cost and capability:

- **Fable 5** (`claude-fable-5`) — the deep-reasoning tier. Anthropic's most
  capable released model, and the most expensive ($10/$50 per MTok), so it runs
  **sparingly**: on a fitness plateau, or every Nth loop (`FABLE_EVERY`). It does
  the hard thinking the per-loop planner keeps stepping around — re-benchmarking to
  the leader's next tier, finding the one load-bearing gap, adjudicating unresolved
  security items — and writes a strategy note the next normal loop executes. It
  never merges directly.
- **Opus** — the default planner/orchestrator. Drives every loop and performs all
  writes.
- **Sonnet 5** — the judgment workers (critique, benchmark, security audit,
  research). Heavy use.
- **Haiku** — the mechanical workers (survey, verification). Heavy use.

**Fable can refuse.** Fable 5 ships safety classifiers and may decline a request
(`stop_reason: "refusal"`). The driver detects this and **automatically falls back
to Opus** for that pass, so a refusal never stalls the loop. Set `USE_FABLE=0` to
turn the deep tier off entirely (Opus then does the deep passes) for strict cost
control.

---

## Self-evolution (opt-in capability modes)

Beyond the per-loop self-learning, four modes push toward a self-evolving system —
each **off or safe by default**, each inside the existing valves:

- **PQC lens** (`PQC_LENS=1`, on by default) — every security verdict and the
  security fitness axis now include post-quantum readiness: quantum-vulnerable
  signatures, crypto-agility, ECDSA→ML-DSA migration posture (skill §8).
- **Self-compete** (`SELF_COMPETE=1`) — for the single highest-cost-of-delay gap each
  loop, the loop builds **two rival implementations** on separate branches, security-
  gates both, scores both on the same fitness function, keeps the winner's branch and
  deletes the loser's. Real competition, bounded to one gap so cost stays predictable.
- **Tooling self-improvement** (`TOOLING_SELF_IMPROVE=1`) — the loop may file issues
  and stacked PRs against its **own** operating manual (`program.md`, `arsenal.md`,
  the driver, the skills), not just the target app. Same human merge gate.
- **Fitness-change proposals** — the loop may *propose* changes to its own metric,
  but only as a PR labelled `fitness-change` for you to approve. It can **never** edit
  the fitness definition directly or self-merge it.

**The firewall (why this isn't "fully autonomous"):** a system that can silently
rewrite its own success criterion learns to lower the bar instead of clearing it
(reward hacking). So the metric stays human-owned and merging stays a human gate.
Everything else can run unattended; these two boundaries are deliberate, and they're
what make "self-evolving" safe rather than a runaway. See `IMPROVEMENTS.md`.

---

## Running continuously (time-awareness & the "don't stop" model)

The loop is built to **run continuously** and survive the things that would kill a
naïve loop: a single failed or timed-out phase, a Fable refusal (auto-falls back to
Opus), a transient network error, a plateau (escalates to a deep pass), or a loop
that merged nothing this round — it backs off and keeps going, timestamping each
loop and recording elapsed time and estimated spend to `progress.md`.

It deliberately **keeps four safety valves**, each one env var away from off:

- `RUN_UNTIL="2026-08-01"` — run until a date, then stop cleanly (empty = forever).
- `COST_CEILING_USD` — stop above a self-reported spend estimate (`0` = unlimited).
- `NOPROGRESS_LIMIT` — after N loops with no fitness or PR gain, force a Fable deep
  pass to break the rut; at 2×N, stop rather than spin (`0` = never stop for this).
- `MAX_FAILS` — stop after N consecutive *hard* failures (`0` = retry forever).

To run as close to "never stop" as is responsible:
```bash
RUN_UNTIL= COST_CEILING_USD=0 NOPROGRESS_LIMIT=0 MAX_FAILS=0 \
  TARGET_REPO=/path/to/app ./loop.sh
```
That truly won't stop on its own — which is also why it's not the default. See
`IMPROVEMENTS.md` for the full audit behind these choices.

---

## Self-learning & self-improvement

The loop starts each pass from `state/codebase-profile.md` (its growing model of
the app), not a cold read. Each pass it folds in what it learned — new modules,
conventions, hotspots — and **rewrites `prompts/arsenal.md`**: pruning prompts that
produced only noise, and adding new critique prompts from whatever the benchmark
caught that critique missed. `state/evolution.md` is the audit trail of it getting
smarter; `state/scoreboard.json` is the fitness trend.

---

## Tuning (env vars)

| Var | Default | Meaning |
|---|---|---|
| `TARGET_REPO` | git root of cwd | the app to improve |
| `FABLE_MODEL` | `claude-fable-5` | deep-reasoning tier (plateau / every Nth loop) |
| `ORCH_MODEL` | `opus` | default planner/orchestrator |
| `WORKER_MODEL` | `sonnet` | judgment workers (Sonnet 5) |
| `SCAN_MODEL` | `haiku` | mechanical workers (Haiku) |
| `USE_FABLE` | `1` | `0` disables the deep tier (Opus does deep passes) |
| `FABLE_EVERY` | `0` | `>0` runs a deep pass every Nth loop (else plateau-only) |
| `FALLBACK_MODEL` | `opus` | what a Fable refusal falls back to |
| `LOOP_GOAL` | optimize…security & perf | the north-star goal injected into every phase |
| `SELF_COMPETE` | `0` | `1` = rival branches on the top gap each loop; winner survives (Phase 5b) |
| `TOOLING_SELF_IMPROVE` | `0` | `1` = also file issues/PRs against the tooling repo itself |
| `TOOLING_REPO` | tooling dir | git repo for tooling-self-improvement PRs |
| `PQC_LENS` | `1` | include the post-quantum crypto audit lens (§5.8) |
| `ISSUES_ONLY` | `0` | `1` = research-and-raise-issues only; no branches/PRs/code edits (guard-enforced) |
| `COMPETITORS` | Blockscout, Etherscan V2, … | competitor set the explorer gap-hunt compares against |
| `ISSUE_BAR` | evidence + acceptance test | quality bar an issue must clear before it's filed |
| `CONVERGE_SWEEPS` | `2` | consecutive zero-new-issue sweeps that mean "converged, stop" |
| `RUN_UNTIL` | — | `YYYY-MM-DD[THH:MM]` deadline; empty = run indefinitely |
| `COST_CEILING_USD` | `100` | stop above this self-reported spend (0 = unlimited) |
| `NOPROGRESS_LIMIT` | `4` | no-gain loops before a forced deep pass (0 = off; 2× = stop) |
| `MAX_FAILS` | `5` | consecutive hard failures before stopping (0 = retry forever) |
| `SNAPSHOT_KEEP` | `20` | rolling local state snapshots retained |
| `MAX_ITERS` | `0` | loop cap (0 = unbounded) |
| `PHASE_TIMEOUT` | `45m` | hard cap per Claude invocation |
| `MAX_TURNS_LOOP` | `40` | agentic-turn cap per loop |
| `SWARM_MAX` | `10` | max parallel read-only subagents per fan-out (>10 auto-enables Agent Teams) |
| `PAUSE_SECS` | `90` | wait between loops |
| `AUTO_MERGE` | `0` | merge passing stacked PRs (else human gate) |
| `AUTO_APPROVE` | `0` | `1` ⇒ bypassPermissions (sandbox only) |
| `MAIN_BRANCH` | `main` | protected branch |
| `STACK_REVIEWERS` | — | comma-separated GitHub reviewers |

---

## Honest caveats

This is hardened, not infallible — no autonomous system is. Specifically:

- **Verify the CLI surface** against your installed Claude Code version
  (`claude --help`); flags evolve between 2.1.x releases. The driver leans on
  `-p`, `--model`, `--permission-mode`, `--max-turns`, `--add-dir`,
  `--append-system-prompt-file`.
- The **verification harness commands** (Lighthouse/axe/`npm test`) assume the
  stack the surveyor discovers; for non-JS stacks the orchestrator adapts them in
  Phase R, but sanity-check the first baseline.
- **First run unattended, watch it.** Confirm the discovery profile and the first
  baseline before leaving it alone, and run against an isolated worktree/branch
  until you trust it.
- The guard hook denies a **high-confidence** dangerous set; it is a backstop, not
  a full sandbox. Real isolation (container/VM, least-privilege token) still matters.
