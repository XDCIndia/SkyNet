/**
 * #1327: classify each node of a genesis-declaring chain (see ChainConfig.genesisHash)
 * as on the declared genesis ('match') or on an older one that reuses the chain id
 * ('mismatch'), by asking the reference RPC for the block the node reports.
 *
 * Conservative by design: a block the reference does not have yet (node ahead of the
 * reference) or any RPC error yields `null` = leave the stored status unchanged.
 */
import { jsonRpcCall } from './contract-watches';
import { listGenesisChains } from './chains';

export type GenesisVerdict = 'match' | 'mismatch' | null;
type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

const HASH = /^0x[0-9a-f]{64}$/;
const BATCH = 8;
const MAX_NODES_PER_CHAIN = 500;

export async function classifyNodeGenesis(
  referenceRpcUrl: string,
  height: number,
  hash: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GenesisVerdict> {
  const mine = hash.toLowerCase();
  if (!HASH.test(mine) || !Number.isSafeInteger(height) || height <= 0) return null;
  const res = await jsonRpcCall(referenceRpcUrl, 'eth_getBlockByNumber', [`0x${height.toString(16)}`, false], fetchImpl);
  if (!res.ok || !res.result || typeof res.result !== 'object') return null; // error, or block not found (node ahead)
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
    for (let i = 0; i < rows.length; i += BATCH) {
      await Promise.all(rows.slice(i, i + BATCH).map(async (r) => {
        const verdict = await classifyNodeGenesis(cfg.referenceRpcUrl!, Number(r.block_height), String(r.block_hash), fetchImpl);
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
