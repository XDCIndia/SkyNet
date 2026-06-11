---
description: One sync/parity drift check between a canonical and a candidate XDC node — built to be run repeatedly via /loop
argument-hint: <canonical-rpc-url> <candidate-rpc-url>
allowed-tools: Bash(curl:*)
---

Run **one** parity/drift check between two XDC node JSON-RPC endpoints. Arguments (first = canonical, second = candidate):

$ARGUMENTS

Procedure (use `curl -s -m 10` with JSON-RPC POST bodies):

1. `eth_blockNumber` on both → report both heights and the lag (candidate − canonical).
2. `eth_syncing` on the candidate → report sync stage if syncing.
3. Pick the **common head** H = min(both heights) and fetch `eth_getBlockByNumber(hex(H), false)` on both. Compare `hash`, `stateRoot`, `receiptsRoot`.
4. Also compare block H−16 the same way (catches shallow-reorg flapping vs real divergence).

Verdict line (always print exactly one):
- `✅ PARITY h=<H> lag=<n>` — all fields equal at H and H−16
- `⚠️ LAGGING lag=<n>` — fields equal but candidate is >64 blocks behind (likely still syncing)
- `🚨 P0 HASH MISMATCH at <height>` — any compared field differs at the same height: print both values, and state that per eAI client-port policy all merge work on the candidate stops until root-caused (Lead → Prime if architectural)
- `❌ RPC ERROR` — an endpoint is unreachable/erroring: print which and the error

Keep the whole reply under ~15 lines — this command is designed for recurring use:

```
/loop 10m /eai-parity-watch http://canonical:8545 http://candidate:8545
/loop /eai-parity-watch http://canonical:8545 http://candidate:8545   # self-paced
```

If the previous loop iterations are visible in context, end with a one-line trend (lag shrinking/growing/stable).
