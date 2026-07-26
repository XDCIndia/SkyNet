/**
 * lib/ws-chain-filter.ts — pure helpers for the RT-SERVER-2 per-chain WS
 * payload slimming.
 *
 * A socket may subscribe with an optional chain filter:
 *   { type: 'subscribe', channels: ['nodes', 'blocks'], chainId: 51 }
 * When set, the server sends that socket nodes/blocks frames containing only
 * the selected chain (network entries, nodes array, and the blocks maps
 * keyed by chainId-string). Extracted from ws-server.ts (which self-executes
 * and cannot be imported) so the logic is unit-testable, mirroring the
 * lib/ws-acl.ts pattern.
 */

import type { StatsBlocksPayload, StatsNodesPayload } from './hooks/useWebSocket';

/**
 * Parse the optional `chainId` field of a subscribe message.
 *
 * Returns:
 *  - `undefined` → field absent or invalid: leave the socket's current
 *    filter untouched. Client-controlled input is hostile — non-numeric,
 *    non-integer, non-positive or absurd values are ignored, never trusted.
 *  - `null`      → explicit clear (`chainId: null` or `chainId: 'all'`).
 *  - `number`    → filter the socket to that chain.
 */
export function parseChainIdFilter(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'all') return null;
  const n = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0 || n > Number.MAX_SAFE_INTEGER) {
    return undefined;
  }
  return n;
}

/** `nodes` channel payload narrowed to one chain: matching network summary
 *  entries + matching node rows only. */
export function filterNodesPayloadForChain(
  payload: StatsNodesPayload,
  chainId: number,
): StatsNodesPayload {
  return {
    network: (payload.network ?? []).filter((s) => s.chainId === chainId),
    nodes: (payload.nodes ?? []).filter((n) => n.chainId === chainId),
  };
}

function pickChain<T>(rec: Record<string, T> | undefined, key: string): Record<string, T> {
  if (!rec) return {};
  const value = rec[key];
  return value === undefined ? {} : { [key]: value };
}

/** `blocks` channel payload narrowed to one chain: each chain-keyed map
 *  (charts/topMiners/propagationHistogram/best) keeps only that chain's
 *  entry. An unknown chain yields empty maps — never an error frame. */
export function filterBlocksPayloadForChain(
  payload: StatsBlocksPayload,
  chainId: number,
): StatsBlocksPayload {
  const key = String(chainId);
  return {
    charts: pickChain(payload.charts, key),
    topMiners: pickChain(payload.topMiners, key),
    propagationHistogram: pickChain(payload.propagationHistogram, key),
    best: pickChain(payload.best, key),
    recent: pickChain(payload.recent, key),
  };
}
