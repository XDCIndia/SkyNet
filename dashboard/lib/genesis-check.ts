/**
 * #1327: classify each node of a genesis-declaring chain (see ChainConfig.genesisHash)
 * as on the declared genesis ('match') or on an older one that reuses the chain id
 * ('mismatch'), by asking the reference RPC for the block the node reports.
 *
 * Conservative by design: any RPC error yields `null` = leave the stored status unchanged.
 * A block the reference does not have yet is `null` too, unless the node is more than
 * AHEAD_MARGIN blocks past the reference tip: a node on the declared genesis cannot be that
 * far ahead of it, so it is on an older genesis that reached a greater height ('mismatch').
 */
import { jsonRpcCall } from './contract-watches';
import { listGenesisChains } from './chains';

export type GenesisVerdict = 'match' | 'mismatch' | null;
type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

const HASH = /^0x[0-9a-f]{64}$/;
const BATCH = 8;
const MAX_NODES_PER_CHAIN = 500;
/** Blocks a node may lead the reference tip before it counts as another genesis (~13 min at 12 s slots). */
export const AHEAD_MARGIN = 64;

export async function classifyNodeGenesis(
  referenceRpcUrl: string,
  height: number,
  hash: string,
  fetchImpl: typeof fetch = fetch,
  referenceTip: number | null = null,
): Promise<GenesisVerdict> {
  const mine = hash.toLowerCase();
  if (!HASH.test(mine) || !Number.isSafeInteger(height) || height <= 0) return null;
  const res = await jsonRpcCall(referenceRpcUrl, 'eth_getBlockByNumber', [`0x${height.toString(16)}`, false], fetchImpl);
  // Some RPCs (eRPC, used by ethPandaOps) answer a missing block with an error, not `result: null`.
  const notFound = !res.ok && /block not found/i.test(res.error ?? '');
  if (!res.ok && !notFound) return null;
  if (notFound || !res.result || typeof res.result !== 'object') {
    // Block not found: the node is ahead of the reference. Far ahead = not on this genesis.
    return referenceTip !== null && height > referenceTip + AHEAD_MARGIN ? 'mismatch' : null;
  }
  const ref = (res.result as { hash?: unknown }).hash;
  if (typeof ref !== 'string' || !HASH.test(ref.toLowerCase())) return null;
  return ref.toLowerCase() === mine ? 'match' : 'mismatch';
}

/** One pass over every genesis-declaring chain. Returns the number of nodes whose status changed. */
export async function runGenesisCheck(queryFn: QueryFn, fetchImpl: typeof fetch = fetch): Promise<number> {
  let changed = 0;
  for (const cfg of listGenesisChains()) {
    if (!cfg.referenceRpcUrl) continue;
    const { rows } = await queryFn(
      `SELECT id::text AS id, block_height, block_hash FROM skynet.nodes
        WHERE chain_id = $1 AND last_seen > now() - interval '24 hours'
          AND block_height > 0 AND block_hash IS NOT NULL
        ORDER BY last_seen DESC LIMIT ${MAX_NODES_PER_CHAIN}`,
      [cfg.chainId],
    );
    const tipRes = await jsonRpcCall(cfg.referenceRpcUrl, 'eth_blockNumber', [], fetchImpl);
    const tip = tipRes.ok && typeof tipRes.result === 'string' ? parseInt(tipRes.result, 16) : NaN;
    const referenceTip = Number.isSafeInteger(tip) ? tip : null;
    for (let i = 0; i < rows.length; i += BATCH) {
      await Promise.all(rows.slice(i, i + BATCH).map(async (r) => {
        const verdict = await classifyNodeGenesis(cfg.referenceRpcUrl!, Number(r.block_height), String(r.block_hash), fetchImpl, referenceTip);
        if (!verdict) return;
        const upd = await queryFn(
          `UPDATE skynet.nodes SET genesis_status = $2, genesis_checked_at = now()
            WHERE id = $1::uuid AND genesis_status IS DISTINCT FROM $2 RETURNING 1`,
          [r.id, verdict],
        );
        changed += upd.rows.length;
      }));
    }
  }
  return changed;
}
