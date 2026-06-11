# Orchestration Runtimes — Claude Code Native Features

eAI's coordination model (Lead runs loops, workers execute, evidence gates everything) maps directly onto Claude Code's orchestration primitives. Use the **cheapest primitive that fits**; they compose.

| eAI concept | Claude Code primitive | Shipped as |
|---|---|---|
| Dev↔QA loop (assign → implement → verify → retry ≤3 → escalate) | **Workflow** tool (deterministic multi-agent script) | [`eai-devqa`](../.claude/workflows/eai-devqa.js) |
| Client-port parity verification (phases 2–4) | **Workflow** fan-out + adversarial recheck | [`eai-parity-sweep`](../.claude/workflows/eai-parity-sweep.js) |
| RPC parity phase | **Workflow** per-method compare + judge | [`eai-rpc-parity`](../.claude/workflows/eai-rpc-parity.js) |
| Lead Orchestrator activation | **Custom slash command** | [`/eai-mission`](../.claude/commands/eai-mission.md) |
| Recurring ops watch (sync drift, parity, disk) | **`/loop`** + slash command | [`/eai-parity-watch`](../.claude/commands/eai-parity-watch.md) |
| Single delegation to one worker | **Agent tool** (subagent with `model:`/`effort:` from frontmatter) | the 68 installed workers |
| Long-running side work | **Background agents** (`background: true`, or Ctrl+B) | — |
| "Always orchestrate" sessions | **ultracode** (`/effort ultracode` or keyword) | — |

## Decision guide

**One task, one specialist → Agent tool.** Delegating to an installed eAI worker gives you tier-priced tokens and an isolated context window. Don't orchestrate what a single subagent can do.

**A batch of independent tasks, or anything needing verification → Workflow.** Deterministic control flow (loops, retries, fan-out) lives in the script, not in model judgment. This is the Lead Orchestrator's power tool — `eai-devqa` IS the dev↔QA loop with the retry discipline enforced by code:

```
Run the eai-devqa workflow with args:
{"tasks":[
  {"id":"T1","desc":"Fix receipt RLP encoding in erigon-xdc","tier":"senior",
   "acceptance":["go test ./core/types/... passes","parity harness green on the affected range"]},
  {"id":"T2","desc":"Regenerate RPC docs","tier":"fast","acceptance":["docs build clean"]}
]}
```

Watch progress with `/workflows`. Saved workflows live in `.claude/workflows/` (project) or `~/.claude/workflows/` (user) — the installer copies eAI's there.

**Something to check repeatedly → `/loop`.** Fixed interval or self-paced; runs prompts or slash commands; stop with Esc.

```
/loop 10m /eai-parity-watch http://canonical:8545 http://candidate:8545
/loop 30m check the erigon-xdc sync: head height, peers, disk headroom; alert on stall or <50GB free
/loop /eai-parity-watch http://c:8545 http://x:8545      # Claude picks the cadence
```

**A whole mission → `/eai-mission <spec>`.** Activates Lead behavior: decompose → tier-route → run `eai-devqa` → gate → escalate, with Prime decisions surfaced explicitly rather than guessed.

**Maximum-thoroughness sessions → ultracode.** `/effort ultracode` (or the keyword `ultracode` in a prompt) makes Claude plan a workflow for every substantive task at `xhigh` reasoning. Use for audits and hard ports; drop back with `/effort high`. Disable globally with `CLAUDE_CODE_DISABLE_WORKFLOWS=1`.

## Rules that still apply inside workflows

- **Tier routing survives the runtime.** Workflow `agent()` calls carry per-call `model:` overrides matching eAI tiers (the shipped workflows do this); on the Kimi lane (`scripts/claude-eai.sh --bulk`), `CLAUDE_CODE_SUBAGENT_MODEL` pins every spawned agent to Kimi instead.
- **Evidence over claims.** QA stages are adversarial by construction — verifiers re-run checks, they don't trust reports. Keep it that way when editing the scripts.
- **Escalation is data, not improvisation.** `eai-devqa` returns `escalations[]`; `eai-parity-sweep` returns a `P0_PARITY_MISMATCH` verdict. The Lead acts on those outputs per [`handoff-templates.md`](handoff-templates.md); architectural causes go to Prime.
- **One nesting level.** Workflows can't spawn workflows arbitrarily deep, and subagents don't spawn subagents — keep orchestration flat: Lead (main thread) → workflow → workers.
