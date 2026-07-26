# Live Stakeholder Summaries During Incidents (#748)

Auto-drafted, operator-editable stakeholder summaries for incidents, with
one-click publish to the public status page and Telegram. Builds on the
incident workflow (#645) — see `lib/incident-workflow.ts` for the lifecycle
and timeline this feature renders from.

## How it works

1. **Trigger on state changes.** Every incident state change — the initial
   declaration (ingest path) and each `declared → mitigating → resolved`
   transition — calls `tryAutoDraftSummary()`, which renders a fresh draft
   from the incident row plus its timeline (`skynet.incident_timeline`).
   Drafting is best-effort: failures are logged and swallowed so summaries
   can never break ingest or lifecycle transitions.
2. **Draft content from the timeline.** `buildSummaryDraft()` is a
   deterministic template render (no LLM call): same incident + timeline +
   tone → same text. Operators always edit a predictable starting point.
3. **Tone templates.** Three tones (`TONE_TEMPLATES` in
   `lib/incident-summaries.ts`):
   - `public` — plain language for the status page; no internal IDs; key
     milestones only.
   - `technical` — full operator detail: node IDs, severity, occurrence
     counts, event-by-event timeline.
   - `executive` — impact-first brief; current state + milestones only.
4. **Edit-before-publish.** Drafts (`status = 'draft'`) are mutable via the
   API; editing sets `edited = TRUE`. Published summaries are immutable —
   publish a new draft instead.
5. **One-click publish.** Publishing pushes the draft to:
   - **Status page** — inserted into `skynet.status_page_updates` and
     rendered on `/status` under "Incident Updates" (newest 5).
   - **Telegram** — sent via the existing bot (`TELEGRAM_BOT_TOKEN` /
     `TELEGRAM_CHAT_ID`); skipped when not configured.
   Per-channel outcomes (`published` / `sent` / `skipped` / `failed`) are
   recorded on the summary row and in the incident timeline (`summary`
   events).

## Storage (migration 169)

- `skynet.incident_summaries` — one row per draft: tone, content, edited
  flag, generated_by (`auto` | `manual`), published_channels, timestamps.
- `skynet.status_page_updates` — the public record of published updates;
  rendered by `app/status/page.tsx`.
- `skynet.incident_timeline.event_type` CHECK extended with `'summary'`.

## API

All routes require the standard API auth (same bar as the incident timeline).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/v1/incidents/{id}/summaries` | List summaries, newest first |
| POST | `/api/v1/incidents/{id}/summaries` | Generate a draft. Body: `{ tone?, actor? }` |
| GET | `/api/v1/incidents/{id}/summaries/{summaryId}` | Fetch one summary |
| PATCH | `/api/v1/incidents/{id}/summaries/{summaryId}` | Edit and/or publish. Body: `{ content?, publish?, channels?, actor? }` |

Edit-then-publish is one call: `PATCH { "content": "…", "publish": true,
"channels": ["status_page", "telegram"] }` (channels default to both).
