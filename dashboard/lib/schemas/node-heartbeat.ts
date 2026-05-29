import { z } from 'zod';

/**
 * Node heartbeat ingestion schema — the single source of truth for normalizing
 * untrusted agent payloads into the non-null string shape the rest of the app
 * (and `lib/types.ts`) already assumes.
 *
 * Why this exists: node data arrives from RPC / heartbeat / scraper layers where
 * every field can be null, undefined, or the wrong type. Declaring fields as
 * non-null `string` in `lib/types.ts` and then storing null produced a run of
 * `?.toUpperCase()` crash patches (commits 4575ab6 / e4ad8e8 / 913ea21).
 * Fix the contract once, here, instead of at every `.toLowerCase()` call site.
 *
 * Scope: normalizes the *string* fields the UI calls string methods on. Numeric
 * and nested fields pass through (`.passthrough()`) and are read by the route as
 * before — numbers don't crash on string methods, so they're not the bug.
 * Other ingestion paths (collector, v2, node-registry) are not yet covered — see
 * `.claude/plans/plan-nullsafety.md` §6.
 */

/** Non-null string: null / undefined / wrong-type / blank → `def`, else trimmed value. */
const strDefault = (def: string) =>
  z
    .any()
    .transform((v) => (v == null ? def : v))
    .pipe(z.coerce.string())
    .transform((s) => {
      const t = s.trim();
      return t === '' ? def : t;
    });

/** Genuinely-optional string: null / undefined / blank → null, else trimmed value. */
const strNullable = z.any().transform((v): string | null => {
  if (v == null) return null;
  const t = String(v).trim();
  return t === '' ? null : t;
});

export const HeartbeatInput = z
  .object({
    // Required. Kept as "non-empty string" to match the route's existing `if (!nodeId)`
    // behavior. NOTE: skynet.nodes.id is a UUID column but agents are documented to send
    // arbitrary strings (XDCNET_NODE_ID=my-node-001) — UUID enforcement is intentionally
    // NOT added here; that's an open contract question (see plan-nullsafety.md §6).
    nodeId: z
      .any()
      .transform((v) => (typeof v === 'string' ? v.trim() : v))
      .pipe(z.string({ required_error: 'nodeId is required' }).min(1, 'nodeId is required')),

    network: strDefault('mainnet'),
    // clientType is normalized to lowercase — the UI lowercases it everywhere anyway,
    // and the RPC-fingerprint detection in the route compares against lowercase names.
    clientType: strDefault('unknown').transform((s) => s.toLowerCase()),
    clientVersion: strDefault(''),
    nodeType: strDefault('fullnode'),

    coinbase: strNullable,
    ipv4: strNullable,
    dockerImage: strNullable,
    genesisHash: strNullable,

    // chainId may arrive as string or number; normalize to string | null.
    chainId: z.any().transform((v): string | null => {
      if (v == null) return null;
      const t = String(v).trim();
      return t === '' ? null : t;
    }),
  })
  // Keep every other field (numbers, nested system/txPool/consensus/os/database objects)
  // exactly as sent — the route reads them directly and they are already null-safe.
  .passthrough();

export type HeartbeatInput = z.infer<typeof HeartbeatInput>;
