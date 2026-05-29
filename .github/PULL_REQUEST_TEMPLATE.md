## Closes #<issue-number>

<!--
  Exactly ONE issue per PR. CI enforces this — see .github/workflows/pr-scope.yml.
  If you genuinely need to close sibling issues on the same surface, list them
  on the same line (e.g. `Closes #123, #124`) AND justify in "Why this scope".
-->

## Problem
<one paragraph in plain English — what was broken or missing>

## Solution
<what changed and the key reasoning. Reference the files that changed.>

## Why this scope
<why these issues belong in one PR (if more than one) — or N/A>

## Test plan executed
- [ ] Unit tests added/modified
- [ ] Integration tests pass locally
- [ ] Manual verification: <what>

## Rollback plan
<how to undo this PR safely — a revert, a feature flag flip, a config change>

## Feature flag
<flag name + default state, or N/A>

<!-- Optional sections below — humans can leave blank. -->

## Bench Rig (optional)
- Before: `<metric>: <value>`
- After:  `<metric>: <value>` (Δ <delta>, noise ±<σ>)

## Agent (optional)
<which swarm agent owned this PR>

## Pre-commit hooks (optional)
<list which ran; `--no-verify` is FORBIDDEN on PR commits.
Hook failure = change isn't ready, not a check to bypass.>
