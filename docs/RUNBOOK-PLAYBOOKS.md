# Runbook Playbooks (Issue #751)

Declarative playbook format executed by the runbook engine
(`dashboard/services/runbook-engine.ts`). A playbook is the `steps` JSONB
column of a row in `skynet.runbooks`, plus two runbook-level metadata
fields:

- `blast_radius` — `node` | `service` | `network`; the worst-case impact if
  the playbook misfires. Surfaced in the UI and proposals so an operator can
  weigh the approval decision.
- `source_script` — the `scripts/fix-*.sh` remediation the playbook encodes,
  for traceability between the automated flow and the manual procedure.

## Step schema

```jsonc
{
  "action": "restart",                 // required — see action set below
  "params": {                          // optional, per action
    "minutes": 10,                     // wait only (1–120)
    "check": "block_advanced",         // recheck only — see check kinds
    "peers": ["enode://..."]           // add_peers / remove_peers only
  },
  "preconditions": ["node_online"],    // optional — ALL must pass or the
                                       // step is skipped (audit-logged)
  "destructive": true,                 // optional — overrides the default
                                       // destructiveness of the action
  "rollback": {                        // optional — action that undoes this
    "action": "remove_peers",          // step; used by rollbackRun()
    "params": { "peers": ["enode://..."] }
  }
}
```

### Actions

| Action           | Default      | Effect                                                |
| ---------------- | ------------ | ----------------------------------------------------- |
| `run_diagnostic` | safe         | Queues a diagnostic command for the node.             |
| `wait`           | safe         | Suspends the run for `params.minutes`.                |
| `recheck`        | safe         | Ends the run `completed` if the check passes.         |
| `add_peers`      | safe         | Queues peer additions.                                |
| `remove_peers`   | destructive  | Gates on operator approval in live mode.              |
| `restart`        | destructive  | Gates on operator approval in live mode.              |

A step may override the default with `destructive: true|false`.

### Check kinds (recheck params + preconditions)

- `block_advanced` — latest block height exceeds the height at trigger time.
- `peers_ok` — latest peer count is at or above the peer-drop threshold.
- `node_online` — last heartbeat is within the offline window.

## Execution model

1. **Dry-run first.** Every runbook ships in `dry-run` mode: the full flow
   executes but every action is only logged (`simulated: true`). Switching
   to `live` is an explicit operator action
   (`POST /api/v1/runbooks/[id]/toggle`).
2. **Approval gates.** In live mode a destructive step pauses the run in
   `awaiting_approval` and pages the operator (Telegram + `/runbooks`).
   `POST /api/v1/runbooks/runs/[id]/approve|reject` decides it; a timeout
   aborts the run safely and escalates.
3. **Audit trail.** Every step, skip, decision, timeout and rollback is
   appended to the run's JSONB `log`, and decisions record the operator in
   `approved_by` / `rolled_back_by`.
4. **Rollback.** `POST /api/v1/runbooks/runs/[id]/rollback` reverses the
   destructive steps a completed/failed run executed, in reverse order,
   using each step's `rollback` action. Steps without one are reported as
   irreversible. Initiating a rollback is itself the human decision, so
   rollback commands do not gate again — but each is audit-logged.
5. **One active run per (node, trigger)** — enforced by a partial unique
   index, so repeated alerts cannot stack duplicate remediations.

## Validation

`validatePlaybook(steps)` in the engine is the schema validator used by the
propose API (`GET /api/v1/runbooks/propose?trigger_type=...`). Structural
problems are errors; a destructive step without a `rollback` action is a
warning (some actions, e.g. `restart`, are genuinely irreversible).

## Proposing and starting runs from an agent

```
GET  /api/v1/runbooks/propose?trigger_type=sync_stall   # candidate playbooks
POST /api/v1/runbooks/[id]/run  { "nodeId": "...", "by": "agent" }
```

Both require an operator API key, and destructive steps still gate on human
approval — an agent can propose and start a playbook but can never execute
a destructive action on its own.
