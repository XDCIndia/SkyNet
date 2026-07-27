# Alert-Triggered On-Chain Response Actions (Relayer Workflows)

Issue #707. When an alert fires, SkyNet can execute an on-chain response
action — pause a bridge, blacklist an address, revoke a role — through a
**relayer workflow**: a registered binding of an alert trigger to one encoded
security-response action from the drill catalogue (issue #742,
`lib/security-drills.ts`).

The dashboard **never holds private keys**. Live actions are dispatched to an
external relayer service over HMAC-signed HTTP; the relayer signs and submits
the transaction.

## How it works

```
alert fires (alert-engine)
  └─► tryTriggerRelayerWorkflows(alert)          lib/relayer-workflows.ts
        for each enabled workflow matching (rule type, min severity):
          skip when inside cooldown_minutes
          encode calldata (encodeDrillCalldata — same as drills)
          mode dry_run → eth_call FROM actor_address against the chain RPC
          mode live    → HMAC-signed POST to relayer_url
          record row in skynet.relayer_workflow_executions
```

Trigger matching:

- `trigger_rule_types` — alert rule types the workflow responds to
  (`node_offline`, `contract_event`, `bridge_invariant`, …). Empty array =
  every rule type.
- `min_severity` — the alert's severity must be at least this
  (`info` < `warning` < `critical`; default `critical`).
- `cooldown_minutes` — after a workflow triggers it will not trigger again
  within this window (default 60).

Execution modes:

- `dry_run` (default) — the exact call is simulated via `eth_call` **from the
  relayer actor address** against the chain's configured RPC, so auth gating
  (`onlyOwner` / `onlyRole` / `onlyPauser`) is exercised exactly as the live
  transaction would be. Nothing is sent on-chain. Outcomes: `simulated`,
  `reverted` (decoded `Error(string)` recorded), `failed`.
- `live` — the encoded call is POSTed to `relayer_url` as JSON, signed with
  `RELAYER_SIGNING_SECRET` (GitHub-style `X-SkyNet-Signature: sha256=<hex>`
  header, same scheme as webhook deliveries). The relayer responds `2xx`
  (optionally `{"tx_hash": "0x…"}`) after submitting. Dispatch **fails
  closed** when `RELAYER_SIGNING_SECRET` is unset.

## Safety posture

- Workflows are created **disabled** and in **dry_run** mode — enabling and
  going live are separate deliberate operator actions.
- Every execution (alert-triggered or manual) is recorded with the exact
  calldata snapshot in `skynet.relayer_workflow_executions`.
- A workflow whose execution audit row cannot be written executes nothing —
  an unaudited on-chain action never leaves the dashboard.
- Response actions are fire-and-forget from the alert engine: a failing
  workflow never delays or breaks alerting.

## API

All endpoints require authentication (same posture as
`/api/v1/security-drills`).

```
GET   /api/v1/relayer-workflows              list workflows
POST  /api/v1/relayer-workflows              register a workflow (starts disabled)
GET   /api/v1/relayer-workflows/[id]         workflow + 50 recent executions
PATCH /api/v1/relayer-workflows/[id]         enable/disable, mode, cooldown, filters
POST  /api/v1/relayer-workflows/[id]/trigger manual execution (bypasses cooldown,
                                             works while disabled — rehearse
                                             before enabling)
```

Create example:

```json
POST /api/v1/relayer-workflows
{
  "name": "Pause bridge on invariant breach",
  "trigger_rule_types": ["bridge_invariant"],
  "min_severity": "critical",
  "action": "pause",
  "chain_id": 50,
  "target_address": "0x…",   // bridge contract
  "actor_address": "0x…",    // relayer EOA the live tx is sent from
  "mode": "dry_run",
  "cooldown_minutes": 30
}
```

The encoded action (`action`, `target_address`, `actor_address`,
`param_address`, `param_role`) is immutable after creation — changing what a
workflow does on-chain means registering a new workflow, so audit rows always
match the definition that produced them.

## Relayer service contract

`POST relayer_url`, body:

```json
{
  "type": "skynet.relayer_workflow",
  "execution_id": 123,
  "workflow_id": 7,
  "alert_id": 4567,
  "trigger_source": "alert",
  "chain_id": 50,
  "action": "pause",
  "target": "0x…",
  "from": "0x…",
  "data": "0x8456cb59"
}
```

The relayer verifies `X-SkyNet-Signature` over the raw body with
`RELAYER_SIGNING_SECRET`, submits the transaction from `from`, and returns
`2xx` with an optional `{"tx_hash": "0x…"}`.

## Storage

Migration `179_relayer_workflows`:

- `skynet.relayer_workflows` — registry (trigger, action, mode, cooldown,
  audit counters).
- `skynet.relayer_workflow_executions` — one row per execution: calldata
  snapshot, status (`pending` / `simulated` / `reverted` / `dispatched` /
  `failed`), revert reason, relayer response, tx hash.

## Relationship to security drills (#742)

Drills rehearse an action against a fork/testnet before it is trusted;
workflows execute an action when an alert fires. The recommended rollout:
rehearse the action as a drill, register it as a dry-run workflow, watch the
`simulated` outcomes on real alerts, then flip to `live`.
