# Operational Memory — Incident Knowledge Base (#752)

A searchable knowledge base of past incidents that AI agents query for
context during new ones. Builds on the incident workflow (#645) — see
`lib/incident-workflow.ts` for the lifecycle and timeline this feature
distills from.

## How it works

1. **Auto-capture on resolution.** When an incident's lifecycle reaches
   `resolved`, `tryRecordResolution()` (called from `transitionLifecycle()`)
   distills a knowledge entry from the incident row + its timeline and
   upserts it — one entry per incident, refreshed if the same incident is
   re-resolved. Capture is best-effort: failures are logged and swallowed so
   memory can never break a lifecycle transition.
2. **Facts only, by design.** Auto entries record what happened (`summary`),
   what resolved it (`resolution` — the auto-heal action + outcome, or the
   last operator note), recurrence count, and time-to-resolve. `root_cause`
   stays NULL: at capture time the system rarely knows *why*. Operators
   refine it via `PATCH` after the postmortem.
3. **Curation.** Operators add manual entries (`POST`, `source = 'manual'`,
   not linked to any incident) and refine the curatable fields (`summary`,
   `root_cause`, `resolution`, `tags`) of any entry.
4. **Agent query.** `GET /api/v1/incidents/knowledge/context` ranks past
   incidents against a new one (same type first, then title similarity) and
   returns both the structured entries and a pre-rendered markdown block
   (`context`) that an agent — the alert investigator (#746), the runbook
   engine (#751) — can embed directly in its prompt. `formatEntriesForAgent()`
   is deterministic and bounded, so it is safe for LLM context.

## Storage (migration 172)

- `skynet.incident_knowledge` — one row per lesson: incident link
  (`ON DELETE SET NULL` — lessons outlive retention-purged incidents), type,
  severity, title, summary, root_cause, resolution, tags, occurrences,
  time_to_resolve_seconds, node_name, source (`auto` | `manual`).
- A generated `tsvector` column over the human-readable fields with a GIN
  index backs full-text search; a GIN index on `tags` backs tag filters.
- A partial unique index on `incident_id` (where not null) makes the
  auto-capture upsert race-safe.

## API

All routes require the standard API auth (same bar as the incident timeline).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/v1/incidents/knowledge` | Search. Params: `q?` (full-text), `type?`, `severity?`, `tag?`, `limit?` (default 20, max 100) |
| POST | `/api/v1/incidents/knowledge` | Add a manual entry. Body: `{ incidentType, severity, title, summary, rootCause?, resolution, tags?, nodeName? }` |
| PATCH | `/api/v1/incidents/knowledge` | Refine an entry. Body: `{ id, summary?, rootCause?, resolution?, tags? }` |
| GET | `/api/v1/incidents/knowledge/context` | Agent context. Params: `type?`, `title?`, `limit?` (default 10). Returns `{ entries, context }` where `context` is a prompt-ready markdown block |

Example — an alert-investigation agent fetching context for a new stall:

```
GET /api/v1/incidents/knowledge/context?type=sync_stall&title=Block+height+unchanged
```

## Tests

- `__tests__/lib/incident-knowledge-base.test.ts` — pure helpers: tag
  derivation/normalization, time-to-resolve, summary/resolution
  distillation, agent-context formatter.
- `__tests__/lib/incident-knowledge-base-migration.test.ts` — static guard
  for migration 172 (table shape, constraints, indexes, paired rollback).
