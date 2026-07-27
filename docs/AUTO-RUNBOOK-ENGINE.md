# Auto-Runbook Engine with Human-in-the-Loop

Issue #431. When an alert fires on a node, SkyNet can execute a **runbook** —
an ordered list of remediation steps — automatically. Safe steps
(diagnostics, waits, re-checks, adding peers) run on their own; destructive
steps (restart, remove peers) **pause and wait for a human operator's
approval**, with a safe timeout. Every decision is audit-logged, and executed
destructive actions can be rolled back (issue #751).

The engine **never acts on a node by default**: every runbook starts in
`dry-run` mode, where the full flow executes but every action is only logged
(`simulated: true`). Switching a runbook to `live` is an explicit operator
action.

## How it works

```
alert fires (lib/alert-engine.ts)
  └─► handleAlertFired(alert)                    services/runbook-engine.ts
        for each active runbook matching the trigger type:
          startRun() — one active run per (node, trigger),
                       enforced by a partial unique index
          executeRun() walks the steps:
            preconditions fail        → step skipped (audit-logged)
            wait                      → run sleeps until next_wake_at
            recheck passes            → run completes (self-healed)
            safe command (live)       → queued on skynet.command_queue
            destructive command       → run → 'awaiting_approval',
                                        operator paged (Telegram + dashboard)
            dry-run mode              → everything above is only logged
```

The scheduler tick (`tickRunbooks()`) rides the alert-engine loop: it resumes
runs whose wait window elapsed and **aborts approvals that timed out**
(default 15 minutes per runbook), escalating to the operator so a missed
approval never silently drops a remediation.

Approved commands are dispatched through `skynet.command_queue` and executed
by the node agent — the same command path used by manual operator actions.

## Safety model

- **Dry-run first.** All seeded templates ship in `dry-run`; `live` is an
  explicit per-runbook operator toggle.
- **Human-in-the-loop for destructive steps.** `restart` and `remove_peers`
  (plus any step flagged `destructive: true`) gate on approval. Approve and
  reject are atomic status-guarded claims — a double-click or a race with the
  timeout-abort can never queue the action twice or act on an aborted run.
- **Timeouts fail safe.** An expired approval aborts the run; nothing is
  executed, and the operator is paged.
- **Auditability.** Every step, decision (`approved_by`), timeout, and
  rollback lands in the run's JSONB `log`, visible on `/runbooks`.
- **Rollback** (issue #751). Completed/failed live runs can be rolled back
  from the run history; each destructive step's declarative `rollback` action
  is queued in reverse execution order, attributed to the operator.
- **Blast radius** (issue #751). Runbooks are classified
  `node | service | network` and linked to the `scripts/fix-*.sh` remediation
  they encode, for traceability between the automated flow and the manual
  procedure.

## Components

| Layer | File |
| --- | --- |
| Engine | `dashboard/services/runbook-engine.ts` |
| Alert wiring | `dashboard/lib/alert-engine.ts` (`handleAlertFired`, `tickRunbooks`) |
| Schema | `dashboard/migrations/039_runbook_engine.up.sql` (tables), `176_runbook_playbooks.up.sql` (playbook columns, `rolled_back` status) |
| API | `dashboard/app/api/v1/runbooks/` (see below) |
| UI | `dashboard/app/runbooks/page.tsx` (linked in the sidebar) |
| Playbook format | `docs/RUNBOOK-PLAYBOOKS.md` (issue #751) |
| Tests | `dashboard/__tests__/services/runbook-engine.test.ts`, `dashboard/__tests__/api/v1/runbooks.test.ts`, `dashboard/__tests__/lib/runbook-playbooks-migration.test.ts` |

## API

All endpoints require the operator admin key.

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/v1/runbooks` | GET | List runbooks (seeds templates on first call) |
| `/api/v1/runbooks/{id}/toggle` | POST | Enable/disable a runbook; switch `dry-run` ↔ `live` |
| `/api/v1/runbooks/{id}/run` | POST | Start a run manually against a node |
| `/api/v1/runbooks/propose` | GET | Candidate playbooks for a trigger type (#751) |
| `/api/v1/runbooks/runs` | GET | Run history with audit logs |
| `/api/v1/runbooks/runs/{id}/{approve\|reject}` | POST | Human decision on a pending destructive step |
| `/api/v1/runbooks/runs/{id}/rollback` | POST | Reverse executed destructive steps (#751) |

## Seeded templates

Three starter playbooks ship in `dry-run`, mapped to the manual remediation
scripts: **Sync Stall Recovery** (`sync_stall`), **Peer Drop Recovery**
(`peer_drop`), and **Offline Recovery** (`node_offline`). The alert engine
maps the legacy `peer_count` condition type to the `peer_drop` trigger.

## Acceptance criteria (issue #431)

- [x] Runbooks trigger automatically from alerts (`handleAlertFired`).
- [x] Safe steps execute autonomously; destructive steps gate on human
      approval (`awaiting_approval`, approve/reject API + dashboard UI).
- [x] Approvals time out safely and escalate (`tickRunbooks`,
      `notifyApprovalExpired`).
- [x] Dry-run simulation mode with explicit opt-in to live execution.
- [x] One active run per (node, trigger); races and double-decisions are
      impossible (atomic claims, partial unique index — issue #451).
- [x] Full audit trail per run; rollback of executed actions (#751).
- [x] Operator UI at `/runbooks` with pending-approval queue and run history.
