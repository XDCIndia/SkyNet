/**
 * Per-chain masternode snapshots over XDPoS RPC (#1192 G1).
 *
 * The chain-50 Validator-contract collector (lib/masternode-snapshot-collector.ts)
 * is untouched. This polls XDPoS_getMasternodesByNumber("latest") for every chain
 * flagged `masternodeSnapshotRpc` in lib/chains.ts and upserts chain_id-keyed rows
 * into skynet.masternode_snapshots. Calls go through rpcCallForChain (#1142
 * failover + #1187 breakers) with the #965 SSRF guard, and only for chains that
 * have their OWN configured endpoint (never rpcUrlForChain's mainnet fallback).
 *
 * net2030 answers {number, masternodes} only — no standby/penalty/epoch — so
 * standby/penalized rows are written only when the response carries them, and the
 * epoch is floor(block / registry epochLength) when the response has none.
 */
import { query, queryOne } from './db';
import { logger } from './logger';
import { listChains, getChainConfig } from './chains';
import { chainSpecificRpcUrl, rpcCallForChain } from './rpc';
import { normalizeMasternodesResult, type ValidatorSetCounts } from './xdpos-panel';
import { decodeAddressArray } from './treasury-watch';

/** XDC Validator contract (0x88) and its getCandidates() selector. */
const VALIDATOR_CONTRACT = '0x0000000000000000000000000000000000000088';
const GET_CANDIDATES = '0x06a49fce';
const ZERO_ADDRESS = '0x' + '0'.repeat(40);

export interface SnapshotRow {
  address: string;
  status: 'active' | 'standby' | 'penalized';
}

export interface ParsedSnapshot {
  chainId: number;
  blockNumber: number;
  epoch: number;
  rows: SnapshotRow[];
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const addrs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string' && ADDR.test(a)).map((a) => a.toLowerCase()) : [];

/**
 * Pure: raw RPC result -> rows. null when the response is unusable (never fabricates a set).
 * `candidates` (#1207): Validator-contract getCandidates() for chains whose
 * XDPoS response has no standby list (net2030) — candidates that are not
 * seated become 'standby'. Ignored when the response carries Standbynodes.
 */
export function parseMasternodesSnapshot(
  chainId: number,
  rawResult: unknown,
  candidates: string[] | null = null,
): ParsedSnapshot | null {
  const raw = normalizeMasternodesResult(rawResult);
  if (!raw || raw.Error || !Array.isArray(raw.Masternodes)) return null;
  const n = typeof raw.Number === 'string' ? parseInt(raw.Number, 10) : raw.Number;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const active = addrs(raw.Masternodes);
  if (active.length === 0) return null;
  const seen = new Set(active);
  const rows: SnapshotRow[] = active.map((address) => ({ address, status: 'active' }));
  const standby =
    raw.Standbynodes === undefined && candidates
      ? candidates.filter((a) => a !== ZERO_ADDRESS)
      : addrs(raw.Standbynodes);
  for (const [list, status] of [[standby, 'standby'], [addrs(raw.Penalty), 'penalized']] as const) {
    for (const address of list) {
      if (seen.has(address)) continue;
      seen.add(address);
      rows.push({ address, status });
    }
  }
  const epoch =
    typeof raw.Epoch === 'number' && Number.isFinite(raw.Epoch)
      ? raw.Epoch
      : Math.floor(n / getChainConfig(chainId).epochLength);
  return { chainId, blockNumber: n, epoch, rows };
}

export async function collectChainMasternodeSnapshot(chainId: number): Promise<number> {
  if (chainSpecificRpcUrl(chainId) === null) return 0;
  const result = await rpcCallForChain(chainId, 'XDPoS_getMasternodesByNumber', ['latest'], { guarded: true });
  // #1207: no standby list in the XDPoS response → read the candidate list from
  // the Validator contract. A failure leaves standby unmeasured (no rows), never guessed.
  let candidates: string[] | null = null;
  if (normalizeMasternodesResult(result)?.Standbynodes === undefined) {
    try {
      candidates = decodeAddressArray(
        await rpcCallForChain(chainId, 'eth_call', [{ to: VALIDATOR_CONTRACT, data: GET_CANDIDATES }, 'latest'], { guarded: true }),
      );
    } catch (err) {
      logger.warn('[ChainMasternodeSnapshot] getCandidates failed; standby unmeasured', {
        chainId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const snap = parseMasternodesSnapshot(chainId, result, candidates);
  if (!snap) {
    logger.warn('[ChainMasternodeSnapshot] unusable XDPoS_getMasternodesByNumber response', { chainId });
    return 0;
  }
  const values: unknown[] = [];
  const ph = snap.rows.map((r, i) => {
    values.push(chainId, r.address, r.status, snap.epoch, snap.blockNumber);
    const b = i * 5;
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, NOW())`;
  });
  await query(
    `INSERT INTO skynet.masternode_snapshots (chain_id, address, status, epoch, block_number, collected_at)
     VALUES ${ph.join(', ')}
     ON CONFLICT (chain_id, address, epoch) DO UPDATE SET
       status = EXCLUDED.status, block_number = EXCLUDED.block_number, collected_at = EXCLUDED.collected_at`,
    values,
  );
  // The seated set can change inside an epoch: drop this epoch's members that left it.
  await query(
    `DELETE FROM skynet.masternode_snapshots
      WHERE chain_id = $1 AND epoch = $2 AND NOT (address = ANY($3::text[]))`,
    [chainId, snap.epoch, snap.rows.map((r) => r.address)],
  );
  return snap.rows.length;
}

/** One cycle over every flagged chain; a failing chain never blocks the others. */
export async function collectAllChainMasternodeSnapshots(): Promise<Record<number, number>> {
  const out: Record<number, number> = {};
  for (const cfg of listChains().filter((c) => c.masternodeSnapshotRpc)) {
    try {
      out[cfg.chainId] = await collectChainMasternodeSnapshot(cfg.chainId);
    } catch (err) {
      logger.warn('[ChainMasternodeSnapshot] chain poll failed', {
        chainId: cfg.chainId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

/** Latest-epoch counts for one chain, or null when nothing was collected. */
export async function getChainValidatorSetCounts(chainId: number): Promise<ValidatorSetCounts | null> {
  const row = await queryOne<{
    active: string | number; standby: string | number; penalized: string | number;
    epoch: number | null; as_of: string; addresses: string[] | null; standby_addresses: string[] | null;
  }>(
    `WITH latest AS (SELECT MAX(epoch) AS epoch FROM skynet.masternode_snapshots WHERE chain_id = $1)
     SELECT COUNT(*) FILTER (WHERE status = 'active') AS active,
            COUNT(*) FILTER (WHERE status = 'standby') AS standby,
            COUNT(*) FILTER (WHERE status = 'penalized') AS penalized,
            (SELECT epoch FROM latest) AS epoch,
            MAX(collected_at) AS as_of,
            ARRAY_AGG(address ORDER BY address) FILTER (WHERE status = 'active') AS addresses,
            ARRAY_AGG(address ORDER BY address) FILTER (WHERE status = 'standby') AS standby_addresses
       FROM skynet.masternode_snapshots
      WHERE chain_id = $1 AND epoch = (SELECT epoch FROM latest)`,
    [chainId],
  );
  if (!row || row.epoch == null) return null;
  return {
    chainId,
    active: Number(row.active),
    standby: Number(row.standby),
    penalized: Number(row.penalized),
    epoch: Number(row.epoch),
    asOf: row.as_of,
    addresses: row.addresses ?? [],
    standbyAddresses: row.standby_addresses ?? [],
  };
}
