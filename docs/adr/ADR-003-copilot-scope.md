# ADR-003: SkyNet Copilot — Read-Only Phase 1, No Write Actions

- **Status:** Accepted
- **Date:** 2026-07-27
- **Issue:** [#425 — SkyNet Copilot: natural-language fleet assistant](https://github.com/XDCIndia/SkyNet/issues/425)
- **Deciders:** SkyNet maintainers (XDCIndia), delegated architecture authority
- **Category:** Architecture / AI integration / Security

---

## 1. Context

#425 asks for a conversational assistant that answers questions like "why is
node-04 lagging?" and offers **one-click actions** (restart, force sync, silence
alert).

Current state, verified:

- **No LLM dependency exists in the repo.** `grep` for `@anthropic-ai/*` and
  `openai` in `dashboard/package.json` → 0 hits. `lib/incident-summaries.ts`
  documents its output as "deterministic template renders, not free-form LLM
  output" — the codebase has so far deliberately avoided model calls.
- **The tool layer largely exists.** `lib/mcp-server.ts` implements JSON-RPC 2.0
  MCP at `POST /api/v1/mcp` with **5 read-only tools** (`skynet_get_network_summary`,
  `skynet_list_nodes`, `skynet_get_node`, `skynet_list_alerts`,
  `skynet_get_alert_stats`), each hard-coded parameterised SQL.
- Auth/permissions exist (`lib/auth.ts`, `hasPermission()`), and an audit-log
  write path exists (`services/audit-log.ts` → `skynet.admin_audit_log`).

So the "expose the API as tools" half is done. The unbuilt half is the model
call — and the *dangerous* half is the action buttons.

## 2. Assessment

The write actions are the entire risk. `POST /api/v2/nodes/[id]/actions`
supports `restart`, `resync`, `rollback`, `add-peer` against live XDC
infrastructure. Wiring a natural-language surface to those means a prompt —
possibly containing attacker-influenced text, since node names, alert messages
and peer identifiers all originate outside our trust boundary — can select a
destructive operation on a validator.

That is a materially different security posture from anything currently in the
product, and it is *not* mitigated by "the model is usually right". Today's two
production incidents were both caused by changes that passed every automated
gate; adding a non-deterministic actor to the remediation path without a
confirmation boundary would be indefensible.

## 3. Options Considered

**Option A — full build as specified.** Rejected for now: couples a net-new LLM
dependency, a cost surface, and a write path to live validators in one change.

**Option B — read-only Phase 1, write actions deferred behind a separate ADR
(selected).** Delivers the operator value (ask questions, get grounded answers)
while the destructive surface stays closed.

**Option C — defer entirely.** Rejected: the tool layer is already built and
the read-only slice is genuinely ~2–3 days, so deferring wastes shipped work.

## 4. Decision

**Approve Phase 1: read-only conversational Q&A. Write actions are explicitly
NOT approved by this ADR.**

Phase 1 scope:

1. **Provider: Anthropic Claude**, via `@anthropic-ai/sdk`. Rationale: this
   repo's tooling and docs already standardise on Claude, and MCP is
   Anthropic's protocol, so the existing `lib/mcp-server.ts` tool definitions
   adapt with a schema shim rather than a rewrite. Model choice is an
   implementation detail; default to the current Sonnet tier for cost, and do
   not hard-code a model string outside config.
2. **Tools: exactly the 5 existing read-only MCP tools.** No new tool may be
   added to the copilot's toolset in Phase 1.
3. **Cost ceiling:** a hard monthly token budget enforced server-side, plus
   per-API-key rate limiting reusing `lib/rate-limiter.ts`. The endpoint must
   refuse rather than degrade when the ceiling is hit. No unauthenticated
   access — the copilot route requires a valid API key and inherits that key's
   permissions.
4. **Audit:** every prompt and response logged via `auditLog()` before the
   response is returned, including the resolved tool calls.
5. **Placement:** a single new route `app/api/v1/copilot/route.ts` plus a
   read-only Q&A panel. Behind an env flag, default **off**.

**Ruled out until a follow-up ADR:** any write-capable tool (restart, resync,
rollback, silence, force-sync), any tool that mutates state, and any
auto-execution without an explicit human confirmation step. When that ADR is
written it must specify the confirmation UX (show the exact API call and target
before execution, require a distinct affirmative action, never batch) and a
scoped permission separate from `*`.

## 5. Consequences

### Positive

- Real operator value from work already shipped (#636's MCP server).
- The high-risk surface stays shut, deliberately and in writing.
- Cost is bounded before the first call, not discovered on a bill.

### Negative / accepted risks

- #425's acceptance criteria are **not** fully met by Phase 1; the issue is
  re-scoped, not completed. Action buttons and follow-up actions move out.
- Introduces the repo's first external model dependency and first per-request
  variable cost.
- Answer quality is bounded by 5 read-only tools; some questions will be
  unanswerable. Acceptable — a refusal is better than a fabricated fleet claim.

### Follow-ups

- [ ] Re-scope #425 to Phase 1 read-only (**done in this ADR's issue comment**)
- [ ] Implement `app/api/v1/copilot/route.ts` + MCP→Claude tool shim (**M**)
- [ ] Budget enforcement + audit logging (**S**)
- [ ] File a separate issue for write actions, blocked on a follow-up ADR (**S**)

## 6. References

- `dashboard/lib/mcp-server.ts`, `dashboard/app/api/v1/mcp/route.ts`, `docs/MCP-SERVER.md`
- `dashboard/lib/auth.ts` (`hasPermission`), `dashboard/services/audit-log.ts`
- Write surface deliberately excluded: `dashboard/app/api/v2/nodes/[id]/actions/route.ts`
