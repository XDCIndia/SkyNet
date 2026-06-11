# eAI Handoff Templates

Context loss is the #1 cause of multi-agent coordination failure. Every transfer between agents — Prime→Lead, Lead→worker, worker→testing — uses one of these templates. Each handoff names the **tier** on both ends so the receiving runtime spins the agent up on the right model.

---

## 1. Standard Handoff

```markdown
# eAI Handoff

| Field | Value |
|-------|-------|
| **From** | [Agent] · [tier] |
| **To** | [Agent] · [tier] |
| **Phase** | Phase [N] — [name] |
| **Task** | [Task ID] |
| **Priority** | Critical / High / Medium / Low |
| **Timestamp** | [ISO-8601] |

## Context
- **Project**: [name]
- **State so far**: [what's done — be specific]
- **Relevant files**: [path — what it contains]
- **Dependencies**: [what must be complete first]
- **Constraints**: [technical / timeline / consensus]

## Deliverable
- **What's needed**: [specific, measurable]
- **Acceptance criteria**:
  - [ ] [measurable criterion]
  - [ ] [measurable criterion]
- **Evidence required**: [what proof of completion looks like]
- **Next hop**: [who receives the output, in what format]
```

---

## 2. Assignment (Lead → worker)

```markdown
# eAI Task Assignment

| Field | Value |
|-------|-------|
| **From** | Lead Orchestrator · orchestrator/lead |
| **To** | [Worker] · worker/[senior|bulk|fast] |
| **Task** | [ID] — [description] |
| **Attempt** | [1 / 2 / 3] |

## Why this tier
[One line: why this task fits senior/bulk/fast per routing/models.yaml.]

## Spec
- **Acceptance criteria**: [measurable]
- **Reference**: [architecture / design / API spec paths]
- **Out of scope**: [explicit — prevents scope creep]
- **If this turns out harder than expected**: escalate up-tier with a note; do not silently expand scope.
```

---

## 3. QA Verdict — PASS (testing → Lead)

```markdown
# eAI QA Verdict: PASS ✅

| Field | Value |
|-------|-------|
| **Task** | [ID] — [description] |
| **Verifier** | [Evidence Collector / Reality Checker / ...] · worker/senior |
| **Attempt** | [N] |

## Evidence
- [Screenshot / test output / benchmark — the proof, not a claim]

## Disposition
Ready to merge. [Any follow-ups to file separately.]
```

---

## 4. QA Verdict — FAIL (testing → worker, via Lead)

```markdown
# eAI QA Verdict: FAIL ❌

| Field | Value |
|-------|-------|
| **Task** | [ID] |
| **Verifier** | [Agent] · worker/senior |
| **Attempt** | [N of 3] |

## What failed
- [Specific, reproducible — with evidence]

## Required to pass
- [ ] [Concrete fix]

## Routing
- Attempt < 3 → back to [same worker] with this feedback.
- Attempt = 3 → escalate to Lead: reassign up-tier / decompose / defer.
```

---

## 5. Escalation (worker or Lead → up the chain)

```markdown
# eAI Escalation

| Field | Value |
|-------|-------|
| **From** | [Agent] · [tier] |
| **To** | [Lead · orchestrator/lead] OR [Prime · orchestrator/prime] |
| **Trigger** | 3x QA fail / scope growth / cross-worker conflict / architectural question / irreversible call |

## Situation
[What happened, what was tried.]

## Decision needed
[The specific call. If it's architectural or irreversible → Prime. Otherwise → Lead.]

## Options considered
- [Option A — trade-offs]
- [Option B — trade-offs]
- **Recommendation**: [your pick + why]
```

> Escalate **to Prime** only for architectural or irreversible decisions, or conflicts Lead can't reconcile. Everything else stops at Lead.
