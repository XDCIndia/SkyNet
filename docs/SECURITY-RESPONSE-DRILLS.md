# Security-Response Drill Mode (Issue #742)

Dry-run security-response actions — pause/unpause a bridge, blacklist or
unblacklist an address, grant or revoke a role — on a **fork or testnet**
before the ops relayer executes them on mainnet. A misfired calldata blob or
a wrong target is expensive on mainnet; a drill answers two questions cheaply
and with an audit trail: *would this exact call succeed from the relayer
address?* and *what would it cost?*

## How it works

Drills live in `skynet.security_response_drills` (migration 177) and are
executed by `runSecurityDrill()` (`dashboard/lib/security-drills.ts`) via
`POST /api/v1/security-drills/[id]/run`:

1. **Calldata encoding** — the action is encoded deterministically
   (`encodeDrillCalldata`; selectors derived from the pinned keccak256 in
   `lib/keccak256.ts`, never hardcoded):

   | action        | ABI signature                 | extra params              |
   | ------------- | ----------------------------- | ------------------------- |
   | `pause`       | `pause()`                     | —                         |
   | `unpause`     | `unpause()`                   | —                         |
   | `blacklist`   | `blacklist(address)`          | `param_address`           |
   | `unblacklist` | `unblacklist(address)`        | `param_address`           |
   | `grant_role`  | `grantRole(bytes32,address)`  | `param_role`, `param_address` |
   | `revoke_role` | `revokeRole(bytes32,address)` | `param_role`, `param_address` |

2. **Simulation** — the call is executed via `eth_call` **from the
   `actor_address` (the relayer)** against the rehearsal chain, so auth
   gating (`onlyOwner` / `onlyRole` / pauser checks) is exercised exactly as
   the live transaction would be. `eth_call` persists no state — nothing on
   the rehearsal chain changes.
3. **Gas estimate** — `eth_estimateGas` prices the live transaction. A failed
   estimation is tolerated; the drill still passes on the `eth_call` result.
4. **Outcome persistence** — every run overwrites the outcome columns and
   bumps `run_count`:

   - `passed` — the call simulated successfully (`gas_estimate`,
     `block_number` recorded).
   - `reverted` — the call reverted; `revert_reason` carries the decoded
     Solidity `Error(string)` (custom errors fall back to the RPC message).
   - `failed` — rehearsal RPC unreachable or the stored definition is invalid
     (`last_error`).

No RPC or DB failure throws out of the runner; failures are recorded on the
row so the panel shows what happened.

## Rehearsal target and the mainnet guard

- `rehearsal_rpc_url` set → the drill runs against that endpoint (e.g. an
  anvil/hardhat **fork of mainnet**, which also replays real contract state).
- `rehearsal_rpc_url` unset → the drill runs against the Apothem testnet
  (`XDC_APOTHEM_RPC_URL`, chain 51). The contract must be deployed there for
  the rehearsal to be meaningful.

**Safety guard:** a drill never runs when its resolved rehearsal URL equals
the configured main RPC for the drill's `chain_id` (comparison is case- and
trailing-slash-insensitive). "Rehearsing" against mainnet itself is exactly
the accident this feature exists to prevent; the attempt is recorded as
`failed` with an explanatory `last_error`.

## API

All endpoints require authentication (admin token) — drill definitions reveal
the contracts and relayer addresses an operator would touch in an incident.

```
POST /api/v1/security-drills
{
  "name": "Pause Subnet bridge",
  "action": "pause",                    # see table above
  "chain_id": 50,                       # chain the LIVE action would target
  "target_address": "0x…",              # contract to act on (xdc… accepted)
  "actor_address": "0x…",               # relayer EOA the live tx is sent from
  "param_address": "0x…",               # required for blacklist/role actions
  "param_role": "0x…64hex…",            # required for role actions
  "rehearsal_rpc_url": "http://127.0.0.1:8545",  # optional fork RPC
  "notes": "Rehearsal for incident INC-12"
}
```

`GET /api/v1/security-drills` lists all drills with their latest rehearsal
outcome, newest first.

```
POST /api/v1/security-drills/7/run
{ "executed_by": "alice" }              # optional, recorded for audit
```

The run response returns the updated drill row plus the outcome
(`status`, `passed`, `revertReason`, `gasEstimate`, `blockNumber`). A drill
may be re-run any number of times — rehearsal is cheap, live is not; every
run is counted (`run_count`) and timestamped (`executed_at` / `executed_by`).

## Promoting to live

A `passed` drill is the operator's green light, not an automation hook: the
actual mainnet transaction is still signed and relayed by the ops relayer
through the normal incident process (optionally via a runbook with human
approval gates, see `docs/RUNBOOK-PLAYBOOKS.md`, #751). The drill row is the
audit record that the exact action was rehearsed successfully — and against
which chain state (`block_number`) — before it was taken live.

## Limits

- The catalogue encodes the six actions above. Contracts with non-standard
  security hooks (e.g. `freeze()` instead of `pause()`) need a new entry in
  `ACTION_ABI` (`lib/security-drills.ts`) — one line plus a test.
- Simulation proves the call *would* succeed at the rehearsal tip; it does
  not verify post-conditions (e.g. `paused() == true` afterwards), since
  `eth_call` persists no state. On a fork you control, verify state changes
  with a follow-up transaction of your own.
