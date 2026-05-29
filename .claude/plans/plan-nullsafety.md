# Plan: Node string-field null-safety at the ingestion boundary  ·  issue #<assign>

> Written by the **planner** (Opus). The implementer (Sonnet/Haiku) builds against this and nothing else.
> Reference example for the planner→implementer workflow — see `.claude/plan-template.md`.

## 1. Root cause / goal

We have a recurring crash + commit-churn loop:

```
913ea21 fix: add optional chaining to all remaining toUpperCase calls
e4ad8e8 fix: add optional chaining to prevent null/undefined toUpperCase errors
4575ab6 fix: add optional chaining to prevent toUpperCase null errors
```

**These are symptom patches, not the cause.** The cause is a **type/runtime mismatch**:

- `lib/types.ts` declares node string fields as **non-nullable**:
  `SkyNetNode.clientType: string`, `clientVersion: string`, `status: ...`, `region: string`, `network: string`;
  `BlockchainData.coinbase: string`, `ethstatsName: string`.
- The ingestion route `app/api/v1/nodes/heartbeat/route.ts` reads from `body: any` (no validation) and
  assigns nulls/empties under those very names — e.g.:
  - `app/api/v1/nodes/heartbeat/route.ts:61` → `const coinbase = body.coinbase ?? null;`
  - `app/api/v1/nodes/heartbeat/route.ts:62` → `const clientVer = body.clientVersion ?? null;`
  - `clientType` defaults to the string `'unknown'` but can still be `''`.
- So `null` is persisted and later read back as a value the type system **promises** is a `string`.
  Components then call `.toLowerCase()` / `.slice()` on it and crash at runtime. TypeScript cannot warn,
  **because the declared type is lying about nullability.**

Fixing call sites with `?.` will never converge — every new component re-introduces the bug.
**The fix is to make the boundary honest:** validate + coerce incoming node data with zod so the values
actually match the declared non-null types. Then downstream `?.` becomes unnecessary, and the type system
starts catching the rare remaining cases for real.

## 2. Decision / contract

**A. One zod schema is the single source of truth for ingested node data.**
Create `lib/schemas/node-heartbeat.ts`. It defines the wire shape (everything optional/nullable, since the
agent sends partial data) and **coerces to the canonical non-null shape with defaults**:

```ts
import { z } from 'zod';

// What the agent actually sends — permissive.
export const HeartbeatInput = z.object({
  nodeId: z.string().min(1),                       // required — reject if missing
  blockHeight: z.coerce.number().int().nonnegative().catch(0),
  peerCount: z.coerce.number().int().nonnegative().catch(0),
  network: z.string().trim().catch('mainnet').default('mainnet'),
  clientType: z.string().trim().toLowerCase().catch('unknown').default('unknown'),
  clientVersion: z.string().trim().catch('').default(''),
  coinbase: z.string().trim().nullable().catch(null).default(null),  // genuinely optional → stays nullable
  // ...extend with the other body fields the route currently reads, same pattern...
}).passthrough();   // keep unknown fields; we only normalize the ones we depend on

export type HeartbeatInput = z.infer<typeof HeartbeatInput>;
```

**Contract rules the implementer must hold:**
- Fields the UI treats as always-present **string** (`clientType`, `clientVersion`, `network`, `status`)
  → schema gives a **non-null default** (`''` / `'unknown'` / `'mainnet'`). The declared type becomes true.
- Fields that are genuinely optional (`coinbase`, `ethstatsName`, `ipv4`, …) → keep them
  **`string | null` in `lib/types.ts`** and mark them nullable in the schema. Honesty in both directions.
- `nodeId` missing → `400` (it already effectively must exist). Everything else coerces, never throws.
- Use `.catch(default)` so a malformed field degrades to default rather than 400-ing a whole heartbeat
  (agents are in the field; don't drop their data over one bad value).

**B. `lib/types.ts` is corrected to match reality.** Any field that the boundary can legitimately leave
null becomes `T | null` (or `?`). Any field the boundary now guarantees stays non-null. No field both
"declared `string`" and "assigned `null` at the boundary" may remain.

**C. Downstream `?.` is removed only where the type now proves non-null.** Don't blanket-strip — let
`type-check` tell you which `?.` are now provably redundant vs still needed.

## 3. Files to touch

- `dashboard/lib/schemas/node-heartbeat.ts` — **new** — the zod schema + inferred type (section 2A).
- `dashboard/app/api/v1/nodes/heartbeat/route.ts` — **edit** — replace the `body.x ?? default` ladder
  (lines ~28–63) with `const data = HeartbeatInput.safeParse(body)`; on failure return 400 with
  `data.error`; downstream use `data.data`. Remove the ad-hoc `clientVersionRaw.toLowerCase()` client
  detection block (lines 33–40) — the schema lowercases `clientType`; keep the fingerprint *mapping* but
  feed it the normalized value.
- `dashboard/app/api/v1/nodes/[id]/heartbeat/route.ts` — **edit** — same schema if it ingests the same shape.
- `dashboard/lib/types.ts` — **edit** — reconcile `BlockchainData` / `SkyNetNode` nullability with the contract (section 2B).
- **Call sites** — **edit** — the node-field string-method sites the boundary now makes safe. Confirmed crash-prone ones:
  - `app/nodes/NodesPageContent.tsx:113,209,210,223`
  - `app/fleet/components/ComparisonTable.tsx:97`
  - `app/fleet/components/TopologyMap.tsx:138`
  - `app/nodes/[id]/components/PeerListPanel.tsx:44,45,113`
  - `app/masternodes/[address]/page.tsx:162,165`
  - (full list: `git grep -nE '\.(toUpperCase|toLowerCase|charAt|slice)\(' -- 'app/**/*.tsx'` then filter to node fields)
- **Do NOT change:** `app/api/v1/fleet/status/route.ts:11,17` etc. — those operate on regex `match[1]`,
  which is a different (already-safe) pattern. Don't touch peer-derived fields unless covered by the same schema.

## 4. Steps

1. **(Sonnet)** Write `lib/schemas/node-heartbeat.ts` mirroring every field the heartbeat route currently reads. — judgment: deciding non-null vs nullable per field.
2. **(Sonnet)** Refactor `heartbeat/route.ts` to `safeParse` → 400-on-`!success` → use `parsed.data`. Preserve existing DB insert columns exactly.
3. **(Sonnet)** Reconcile `lib/types.ts` nullability with the schema.
4. **(Haiku)** Run `npm run type-check`; for each newly-redundant `?.` it flags, remove it; for each newly-*surfaced* real null error, fix at the source or keep the guard. Mechanical, type-driven.
5. **(Sonnet)** Add the test in §5.

## 5. Acceptance criteria + proving gate

- [ ] A heartbeat POST with `clientVersion: null`, `coinbase: null`, missing `clientType` is accepted (200) and persisted with `clientType='unknown'`, `clientVersion=''`, `coinbase=null` — **proven by new `__tests__/api/v1/nodes/heartbeat-nullsafety.test.ts`** (mirror existing `heartbeat.test.ts` setup).
- [ ] A heartbeat POST missing `nodeId` returns 400 — same test file.
- [ ] After the type reconciliation, `npm run type-check` passes with **no `?.` added to chase nullability** — the diff should *remove* guards, not add them. — `npm run type-check`.
- [ ] `npm run lint` clean.
- [ ] Existing `__tests__/api/v1/nodes/heartbeat.test.ts` still passes unchanged — `npm test`.

## 6. Out of scope / risks

- **Out of scope:** peer-list (`PeerInfo`) null-safety, the unversioned `app/api/collector/route.ts` ingestion path, and `app/api/v2/**`. Each is its own plan with the same pattern — note in the PR that they remain.
- **Risk:** `.passthrough()` keeps the DB insert working with fields not yet in the schema; if a future
  refactor switches to `.strict()`, unlisted fields silently drop. Document the schema as "normalizes the
  fields the app depends on; passes the rest through."
- **Risk:** removing `?.` too aggressively. Mitigation: only remove guards that `type-check` proves
  redundant (step 4); when in doubt keep the guard.
- **No migration** — this is app-layer only; DB columns already accept null.
