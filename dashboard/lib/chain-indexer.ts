/**
 * Issue #679: XDC chain-data indexer with decoded event/log APIs.
 *
 * The ChainIndexer background job backfills and follows XDC blocks,
 * transactions and contract logs into Postgres (migration 199):
 *
 *   - Per-chain cursor in skynet.chain_indexer_state (chain 50 mainnet,
 *     chain 51 apothem) with chain tip, lag and health for the dashboard.
 *   - Canonical blocks/transactions in skynet.chain_blocks /
 *     skynet.chain_transactions via eth_getBlockByNumber.
 *   - Logs for registered contracts (skynet.chain_indexer_contracts, seeded
 *     with the XDC masternode validator contract and Wrapped XDC) via
 *     eth_getLogs, ABI-decoded into skynet.chain_logs.decoded when topic0
 *     matches a registered event signature.
 *   - Reorg handling: before indexing past the cursor the stored block hash
 *     is compared against the canonical chain; on a mismatch all rows above
 *     the fork point are deleted and the cursor rewound, so the decoded
 *     APIs never serve stale orphaned data.
 *
 * Degradation contract (same as lib/contract-watches.ts): the upstream XDC
 * RPC is known to 502/403, so NO RPC or DB failure may crash the job or the
 * process. A failed chain is marked errored (last_error +
 * consecutive_failures) and its cursor is left alone so the next cycle
 * retries the same range. All node-reported strings (hashes, block numbers)
 * are validated before use — RPC output is hostile input.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from './job-monitor';
import { parseHexBlockNumber } from './rpc-probes';
import { jsonRpcCall, rpcUrlForChain } from './contract-watches';
import { eventTopic0 } from './keccak256';
import { FAVOURITE_CHAIN_IDS, getChainConfig, isQnetChainId, probeGateway } from './chains';
import { beaconUrlForChain, fetchBeaconBlockSize } from './beacon-size';
import { blockBlobCount } from './block-view';
import { recordReorg } from './reorg-events';

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export interface AbiEventInput {
  name: string;
  type: string;
  indexed: boolean;
}

export interface AbiEventDef {
  name: string;
  /** Canonical signature, e.g. "Transfer(address,address,uint256)". */
  signature: string;
  inputs: AbiEventInput[];
}

export interface IndexedContract {
  id: number;
  chainId: number;
  address: string;
  name: string;
  events: AbiEventDef[];
  isActive: boolean;
}

export interface DecodedArg {
  name: string;
  type: string;
  /** Decoded value rendered as a string (addresses lowercase 0x…). */
  value: string;
}

export interface DecodedEvent {
  name: string;
  signature: string;
  args: DecodedArg[];
}

export interface ChainIndexerStateRow {
  chain_id: number;
  last_indexed_block: string | number;
  last_indexed_hash: string | null;
  chain_tip: string | number | null;
  status: string;
  last_error: string | null;
  consecutive_failures: number;
  last_run_at: string | null;
  updated_at: string;
}

export interface IndexCycleSummary {
  chainsProcessed: number;
  blocksIndexed: number;
  transactionsIndexed: number;
  logsIndexed: number;
  eventsDecoded: number;
  reorgsHandled: number;
  /** Chains left in errored state this run. */
  errored: number;
  /** True when the migration-199 tables are missing (not applied yet). */
  tableMissing: boolean;
}

/**
 * Chains this indexer follows by default when a cycle is not given an
 * explicit `chainIds` override (see IndexerDeps below).
 *
 * #826: sourced from the chain registry's favourites (lib/chains.ts)
 * instead of a hardcoded `[50, 51]` literal — this used to silently drop
 * 5151 and 34093 (one of the largest fleets on this instance) from the
 * default set. Still not a gate: any caller can pass whatever chainIds it
 * discovers (e.g. every distinct chain_id currently reporting) and this
 * default is only what runs when nobody does.
 */
// Favourites that store blocks (persistBlocks). Other favourites are memory-only: no chain_blocks rows.
export const INDEXED_CHAIN_IDS: readonly number[] = FAVOURITE_CHAIN_IDS.filter((id) => getChainConfig(id).persistBlocks === true);

/**
 * Favourites plus every chain with a node reporting in the last hour that the xOne gateway serves:
 * the QNet range 5051-5099 directly, any other id when https://rpc.xone.sh/<id> answers eth_chainId
 * with that id (lib/chains.ts probeGateway, cached). Those chains resolve their RPC to the gateway
 * (dynamicRpcUrl), so a new QNet network is indexed as soon as its nodes report. 50/51 are never probed.
 */
export async function defaultIndexedChainIds(queryFn: QueryFn, probe: (chainId: number) => Promise<boolean> = probeGateway): Promise<number[]> {
  const ids = new Set<number>(INDEXED_CHAIN_IDS);
  try {
    const res: any = await queryFn(
      `SELECT DISTINCT chain_id FROM skynet.nodes WHERE last_seen > NOW() - INTERVAL '1 hour'`);
    // Only chains that opt in to stored blocks (persistBlocks). A discovered gateway chain stays
    // memory-only: at 0.3 s blocks the 25-blocks/30 s indexer never catches up, and the gateway
    // RPC is pruned, so it would fall off the node's window and error.
    const reporting = (res?.rows ?? []).map((r: any) => Number(r.chain_id))
      .filter((id: number) => !ids.has(id) && getChainConfig(id).persistBlocks === true);
    const served = await Promise.all(reporting.map((id: number) => isQnetChainId(id) || probe(id)));
    reporting.forEach((id: number, i: number) => { if (served[i]) ids.add(id); });
  } catch { /* discovery is best-effort; favourites still run */ }
  return [...ids];
}

/** Confirmations before a block is indexed — protects against short reorgs. */
export const INDEXER_CONFIRMATIONS = 4;
/** Bound one indexing cycle so a long outage doesn't produce a huge run. */
export const MAX_BLOCKS_PER_CYCLE = 25;
/** First cycle on a fresh cursor backfills only this many blocks. */
export const INITIAL_BACKFILL_BLOCKS = 100;
/** How far back a reorg may unwind before the indexer gives up and errors. */
export const MAX_REORG_DEPTH = 32;

const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/;
const HEX_WORD = /^[0-9a-fA-F]{64}$/;

// ─────────────────────────────────────────────────────────────
// ABI log decoding (pure — unit tested without RPC/DB)
// ─────────────────────────────────────────────────────────────

function isDynamicType(type: string): boolean {
  return (
    type === 'string' ||
    type === 'bytes' ||
    type.endsWith('[]') ||
    /^\(.+\)$/.test(type) ||
    /\[\d+\]$/.test(type)
  );
}

/** Decode one 32-byte ABI word for a static type. Returns null if unsupported. */
export function decodeAbiWord(type: string, wordHex: string): string | null {
  if (!HEX_WORD.test(wordHex)) return null;
  const word = `0x${wordHex}`;
  if (type === 'address') {
    return `0x${wordHex.slice(24).toLowerCase()}`;
  }
  if (/^uint\d{0,3}$/.test(type)) {
    return BigInt(word).toString(10);
  }
  if (/^int\d{0,3}$/.test(type)) {
    const v = BigInt(word);
    const signed = v >= 1n << 255n ? v - (1n << 256n) : v;
    return signed.toString(10);
  }
  if (type === 'bool') {
    return BigInt(word) === 0n ? 'false' : 'true';
  }
  const bytesMatch = /^bytes([1-9]|[12]\d|3[0-2])$/.exec(type);
  if (bytesMatch) {
    const n = Number(bytesMatch[1]);
    return `0x${wordHex.slice(0, n * 2).toLowerCase()}`;
  }
  return null;
}

/**
 * Decode an RPC log against a registered event definition.
 * Returns null when topic0 does not match the event signature or the log is
 * malformed — the caller then stores the log undecoded. Dynamic-typed args
 * are rendered as their raw 32-byte word (indexed dynamics are keccak
 * hashes of the value by ABI design).
 */
export function decodeEventLog(
  def: AbiEventDef,
  topics: string[],
  data: string
): DecodedEvent | null {
  if (!Array.isArray(topics) || topics.length === 0) return null;
  const expected = eventTopic0(def.signature);
  if (String(topics[0]).toLowerCase() !== expected.toLowerCase()) return null;

  const indexed = def.inputs.filter((i) => i.indexed);
  if (topics.length !== indexed.length + 1) return null;

  const dataHex = typeof data === 'string' && data.startsWith('0x') ? data.slice(2) : '';
  const words = dataHex.length / 64; // 64 hex chars per 32-byte word
  const args: DecodedArg[] = [];
  let topicIdx = 1;
  let wordIdx = 0;

  for (const input of def.inputs) {
    let value: string | null;
    if (input.indexed) {
      const topic = topics[topicIdx++] ?? '';
      const word = topic.startsWith('0x') ? topic.slice(2) : topic;
      // Indexed dynamic values are keccak hashes per the ABI — not decodable.
      value = isDynamicType(input.type) ? `0x${word.toLowerCase()}` : decodeAbiWord(input.type, word);
    } else {
      if (isDynamicType(input.type)) {
        // Render the offset word; full dynamic decoding is out of scope.
        const raw = dataHex.slice(wordIdx * 64, wordIdx * 64 + 64);
        value = raw.length === 64 ? `0x${raw.toLowerCase()}` : null;
        wordIdx++;
      } else {
        const raw = dataHex.slice(wordIdx * 64, wordIdx * 64 + 64);
        value = decodeAbiWord(input.type, raw);
        wordIdx++;
      }
    }
    if (value === null) return null;
    args.push({ name: input.name, type: input.type, value });
  }

  // Extra words in data would mean the def is stale — treat as undecodable.
  if (wordIdx > words) return null;
  return { name: def.name, signature: def.signature, args };
}

/** topic0 lookup map for a contract's registered events. */
export function eventDefsByTopic0(events: AbiEventDef[]): Map<string, AbiEventDef> {
  const map = new Map<string, AbiEventDef>();
  for (const def of events) {
    if (!def || typeof def.signature !== 'string' || !Array.isArray(def.inputs)) continue;
    map.set(eventTopic0(def.signature).toLowerCase(), def);
  }
  return map;
}

// ─────────────────────────────────────────────────────────────
// Row mapping + registry reads
// ─────────────────────────────────────────────────────────────

export function rowToContract(r: any): IndexedContract {
  let events: AbiEventDef[] = [];
  try {
    const raw = typeof r.events === 'string' ? JSON.parse(r.events) : r.events;
    if (Array.isArray(raw)) events = raw;
  } catch {
    events = [];
  }
  return {
    id: Number(r.id),
    chainId: Number(r.chain_id),
    address: String(r.address).toLowerCase(),
    name: String(r.name),
    events,
    isActive: Boolean(r.is_active),
  };
}

export function isMissingTable(err: any): boolean {
  return typeof err?.message === 'string' && err.message.includes('does not exist');
}

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

// ─────────────────────────────────────────────────────────────
// Reorg handling
// ─────────────────────────────────────────────────────────────

async function fetchBlockHash(
  rpcUrl: string,
  blockNumber: number,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const res = await jsonRpcCall(
    rpcUrl,
    'eth_getBlockByNumber',
    [`0x${blockNumber.toString(16)}`, false],
    fetchImpl
  );
  if (!res.ok || !res.result || typeof res.result !== 'object') return null;
  const hash = (res.result as any).hash;
  return typeof hash === 'string' && HEX_32_BYTES.test(hash) ? hash.toLowerCase() : null;
}

/**
 * Verify the stored cursor block is still canonical; on a reorg delete all
 * indexed rows above the fork point and rewind the cursor. Returns the
 * cursor block number to continue from, or null when the reorg is deeper
 * than MAX_REORG_DEPTH (caller marks the chain errored and retries — the
 * rewind makes progress every cycle so it eventually recovers).
 */
export async function handleReorgIfNeeded(
  queryFn: QueryFn,
  rpcUrl: string,
  chainId: number,
  lastIndexedBlock: number,
  lastIndexedHash: string | null,
  fetchImpl: typeof fetch,
  /** #1327: genesis timestamp (unix s) of a genesis-declaring chain. Rows indexed before it belong to an older genesis that reused the chain id: the walk stops at them and deletes never touch them. */
  genesisTimestampSec?: number
): Promise<{ cursor: number; rewound: boolean } | null> {
  if (lastIndexedBlock < 0 || lastIndexedHash == null) {
    return { cursor: lastIndexedBlock, rewound: false };
  }

  const canonicalHash = await fetchBlockHash(rpcUrl, lastIndexedBlock, fetchImpl);
  if (canonicalHash === null) return null; // RPC hiccup — retry next cycle
  if (canonicalHash === lastIndexedHash.toLowerCase()) {
    return { cursor: lastIndexedBlock, rewound: false };
  }

  // Walk back along the stored chain until it agrees with the canonical one.
  let forkPoint = lastIndexedBlock - 1;
  const floor = Math.max(-1, lastIndexedBlock - MAX_REORG_DEPTH);
  let matched = false;
  const dropped: string[] = [lastIndexedHash.toLowerCase()];
  while (forkPoint > floor) {
    const stored = genesisTimestampSec != null
      ? await queryFn(
          `SELECT hash, (timestamp < to_timestamp($3)) AS foreign_genesis
             FROM skynet.chain_blocks WHERE chain_id = $1 AND number = $2`,
          [chainId, forkPoint, genesisTimestampSec]
        )
      : await queryFn(
          `SELECT hash FROM skynet.chain_blocks WHERE chain_id = $1 AND number = $2`,
          [chainId, forkPoint]
        );
    const storedHash = stored.rows[0]?.hash;
    if (storedHash == null) break; // gap in stored chain — fork point found
    if (genesisTimestampSec != null && stored.rows[0]?.foreign_genesis === true) break; // older-genesis row: treat as a gap
    const canonical = await fetchBlockHash(rpcUrl, forkPoint, fetchImpl);
    if (canonical === null) return null; // RPC hiccup mid-rewind
    if (canonical === String(storedHash).toLowerCase()) {
      matched = true;
      break;
    }
    dropped.push(String(storedHash).toLowerCase());
    forkPoint--;
  }
  if (!matched && forkPoint <= floor && lastIndexedBlock - forkPoint >= MAX_REORG_DEPTH) {
    // Deeper than we are willing to unwind in one pass: rewind by
    // MAX_REORG_DEPTH anyway so repeated cycles converge.
    forkPoint = floor;
  }

  logger.warn('[ChainIndexer] reorg detected, rewinding', {
    chainId,
    from: lastIndexedBlock,
    to: forkPoint,
  });

  for (const table of ['chain_logs', 'chain_transactions', 'chain_blocks']) {
    // chain_blocks names its height column `number` (the other two: block_number).
    const heightCol = table === 'chain_blocks' ? 'number' : 'block_number';
    // #1327: on a genesis-declaring chain only rows indexed after the genesis are ours to delete
    // (indexed_at is the wall clock of indexing; old-genesis rows were indexed before it).
    await queryFn(
      `DELETE FROM skynet.${table} WHERE chain_id = $1 AND ${heightCol} > $2${genesisTimestampSec != null ? ' AND indexed_at >= to_timestamp($3)' : ''}`,
      genesisTimestampSec != null ? [chainId, forkPoint, genesisTimestampSec] : [chainId, forkPoint]
    );
  }
  const newHash = forkPoint >= 0 ? await fetchBlockHash(rpcUrl, forkPoint, fetchImpl) : null;
  await queryFn(
    `UPDATE skynet.chain_indexer_state
        SET last_indexed_block = $2, last_indexed_hash = $3, updated_at = NOW()
      WHERE chain_id = $1`,
    [chainId, forkPoint, newHash]
  );
  // #1144: one event row per unwind; a failed write is logged, never thrown.
  await recordReorg(
    {
      chainId,
      depth: lastIndexedBlock - forkPoint,
      forkBlock: forkPoint,
      oldHeadHash: lastIndexedHash.toLowerCase(),
      newHeadHash: canonicalHash,
      droppedHashes: dropped,
      source: 'indexer',
    },
    async (sql, params) => (await queryFn(sql, params)).rows
  );
  return { cursor: forkPoint, rewound: true };
}

// ─────────────────────────────────────────────────────────────
// Indexer cycle
// ─────────────────────────────────────────────────────────────

export interface IndexerDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  rpcUrlForChain?: (chainId: number) => string | null;
  chainIds?: readonly number[];
}

export async function markChainErrored(
  queryFn: QueryFn,
  chainId: number,
  message: string
): Promise<void> {
  await queryFn(
    `INSERT INTO skynet.chain_indexer_state
       (chain_id, status, last_error, consecutive_failures, last_run_at, updated_at)
     VALUES ($1, 'errored', $2, 1, NOW(), NOW())
     ON CONFLICT (chain_id) DO UPDATE SET
       status = 'errored',
       last_error = $2,
       consecutive_failures = skynet.chain_indexer_state.consecutive_failures + 1,
       last_run_at = NOW(),
       updated_at = NOW()`,
    [chainId, message.slice(0, 500)]
  );
  logger.warn('[ChainIndexer] chain errored', { chainId, error: message.slice(0, 200) });
}

function sanitizeError(err: unknown, maxLen = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

function hexQuantityToDecimalString(value: unknown): string | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  return BigInt(value).toString(10);
}

function sanitizeAddress(value: unknown): string | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) return null;
  return value.toLowerCase();
}

interface RawTx {
  hash: string;
  from: string | null;
  to: string | null;
  value: string | null;
  gas: string | null;
  methodId: string | null;
}

function parseBlockTxs(raw: unknown): RawTx[] {
  if (!Array.isArray(raw)) return [];
  const txs: RawTx[] = [];
  for (const tx of raw) {
    if (!tx || typeof tx !== 'object') continue;
    const t = tx as any;
    if (typeof t.hash !== 'string' || !HEX_32_BYTES.test(t.hash)) continue;
    const input = typeof t.input === 'string' ? t.input : '';
    txs.push({
      hash: t.hash.toLowerCase(),
      from: sanitizeAddress(t.from),
      to: sanitizeAddress(t.to),
      value: hexQuantityToDecimalString(t.value),
      gas: hexQuantityToDecimalString(t.gas),
      methodId: /^0x[0-9a-fA-F]{8}/.test(input) ? input.slice(0, 10).toLowerCase() : null,
    });
  }
  return txs;
}

/**
 * One indexing cycle across all supported chains. Never throws.
 * Deps are injectable for tests; production uses lib/db + global fetch.
 */
export async function runChainIndexer(deps: IndexerDeps = {}): Promise<IndexCycleSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;
  const chainIds = deps.chainIds ?? await defaultIndexedChainIds(queryFn);

  const summary: IndexCycleSummary = {
    chainsProcessed: 0,
    blocksIndexed: 0,
    transactionsIndexed: 0,
    logsIndexed: 0,
    eventsDecoded: 0,
    reorgsHandled: 0,
    errored: 0,
    tableMissing: false,
  };

  for (const chainId of chainIds) {
    try {
      summary.chainsProcessed++;
      await indexChain(chainId, queryFn, fetchImpl, urlForChain, summary);
    } catch (err: any) {
      if (isMissingTable(err)) {
        // Migration 199 not applied yet — idle quietly, expected pre-deploy.
        summary.tableMissing = true;
        return summary;
      }
      summary.errored++;
      logger.error('[ChainIndexer] cycle failed for chain',
        err instanceof Error ? err : new Error(String(err)),
        { chainId });
      await markChainErrored(queryFn, chainId, sanitizeError(err)).catch(() => {});
    }
  }

  return summary;
}

async function indexChain(
  chainId: number,
  queryFn: QueryFn,
  fetchImpl: typeof fetch,
  urlForChain: (chainId: number) => string | null,
  summary: IndexCycleSummary
): Promise<void> {
  const rpcUrl = urlForChain(chainId);
  if (!rpcUrl) {
    summary.errored++;
    await markChainErrored(queryFn, chainId, `unsupported chain_id ${chainId}`);
    return;
  }

  // #1327: a chain that declares a genesis hash is only indexed from an RPC whose block 0 matches it
  // (the chain id was reused by newer devnets; the configured RPC may still be an old-genesis node).
  const decl = getChainConfig(chainId);
  if (decl.genesisHash) {
    const rpcGenesis = await fetchBlockHash(rpcUrl, 0, fetchImpl);
    if (rpcGenesis === null) {
      summary.errored++;
      await markChainErrored(queryFn, chainId, 'genesis check failed (RPC unreachable or block 0 missing)');
      return;
    }
    if (rpcGenesis !== decl.genesisHash.toLowerCase()) {
      summary.errored++;
      await markChainErrored(queryFn, chainId, `genesis mismatch: RPC block 0 is ${rpcGenesis}, declared ${decl.genesisHash} — not indexing`);
      return;
    }
  }

  // Registry for this chain (decode config lives in the DB, not code).
  const contractsRes = await queryFn(
    `SELECT id, chain_id, address, name, events, is_active
       FROM skynet.chain_indexer_contracts
      WHERE chain_id = $1 AND is_active
      ORDER BY id`,
    [chainId]
  );
  const contracts = contractsRes.rows.map(rowToContract);
  const decoderByAddress = new Map(
    contracts.map((c) => [c.address, eventDefsByTopic0(c.events)] as const)
  );

  // Chain tip (per cycle, not per block).
  const tipRes = await jsonRpcCall(rpcUrl, 'eth_blockNumber', [], fetchImpl);
  if (!tipRes.ok) {
    summary.errored++;
    await markChainErrored(queryFn, chainId, `eth_blockNumber failed: ${tipRes.error}`);
    return;
  }
  const tip = parseHexBlockNumber(tipRes.result);
  if (tip === null) {
    summary.errored++;
    await markChainErrored(queryFn, chainId, 'eth_blockNumber returned invalid result');
    return;
  }
  const safeTip = tip - INDEXER_CONFIRMATIONS;
  if (safeTip < 0) return; // chain too young — nothing to index

  // Cursor, creating the state row on first run.
  const stateRes = await queryFn(
    `INSERT INTO skynet.chain_indexer_state (chain_id, chain_tip, status, last_run_at, updated_at)
     VALUES ($1, $2, 'indexing', NOW(), NOW())
     ON CONFLICT (chain_id) DO UPDATE SET
       chain_tip = $2, status = 'indexing', last_run_at = NOW(), updated_at = NOW()
     RETURNING last_indexed_block, last_indexed_hash`,
    [chainId, tip]
  );
  let cursor = Number(stateRes.rows[0]?.last_indexed_block ?? -1);
  let cursorHash = stateRes.rows[0]?.last_indexed_hash ?? null;

  // #1327: a cursor that sits on a block from an older genesis is not a reorg: restart the cursor
  // WITHOUT deleting anything (old rows stay, hidden from the blocks view; overlapping heights are
  // overwritten in place as the new chain is indexed). Without this the reorg walk would rewind
  // 32 blocks per cycle and delete every old row.
  if (decl.genesisTimestamp != null && cursor >= 0) {
    const cur = await queryFn(
      `SELECT (timestamp < to_timestamp($3)) AS foreign_genesis FROM skynet.chain_blocks WHERE chain_id = $1 AND number = $2`,
      [chainId, cursor, decl.genesisTimestamp]
    );
    if (cur.rows[0]?.foreign_genesis === true) {
      logger.warn('[ChainIndexer] cursor is on a previous genesis, restarting cursor (no rows deleted)', { chainId, cursor });
      cursor = -1;
      cursorHash = null;
      await queryFn(
        `UPDATE skynet.chain_indexer_state SET last_indexed_block = -1, last_indexed_hash = NULL, updated_at = NOW() WHERE chain_id = $1`,
        [chainId]
      );
    }
  }

  // Reorg check before extending the chain.
  const reorg = await handleReorgIfNeeded(queryFn, rpcUrl, chainId, cursor, cursorHash, fetchImpl, decl.genesisTimestamp);
  if (reorg === null) {
    summary.errored++;
    await markChainErrored(queryFn, chainId, 'reorg check failed (RPC unreachable)');
    return;
  }
  cursor = reorg.cursor;
  if (reorg.rewound) summary.reorgsHandled++;

  const fromBlock =
    cursor >= 0 ? cursor + 1 : Math.max(0, safeTip - INITIAL_BACKFILL_BLOCKS + 1);
  if (fromBlock > safeTip) {
    // Up to date — clear any previous errored state.
    await queryFn(
      `UPDATE skynet.chain_indexer_state
          SET status = 'ok', last_error = NULL, consecutive_failures = 0, updated_at = NOW()
        WHERE chain_id = $1`,
      [chainId]
    );
    return;
  }
  const toBlock = Math.min(safeTip, fromBlock + MAX_BLOCKS_PER_CYCLE - 1);

  const range = await indexRange(
    { chainId, rpcUrl, queryFn, fetchImpl, contracts, decoderByAddress, summary, beaconUrl: beaconUrlForChain(chainId) },
    fromBlock,
    toBlock
  );
  if (!range.ok) return; // cursor not advanced — retry same range next cycle

  // Advance the cursor only on success; clears the errored state.
  await queryFn(
    `UPDATE skynet.chain_indexer_state
        SET last_indexed_block = $2,
            last_indexed_hash = $3,
            chain_tip = $4,
            status = 'ok',
            last_error = NULL,
            consecutive_failures = 0,
            updated_at = NOW()
      WHERE chain_id = $1`,
    [chainId, toBlock, range.lastHash, tip]
  );
}

/** #1175: `size` field of eth_getBlockByNumber (hex quantity) as an INTEGER, or null. */
export function blockSizeBytes(raw: unknown): number | null {
  const n = parseHexBlockNumber(raw);
  return n !== null && n >= 0 && n <= 2_147_483_647 ? n : null;
}

export interface RangeContext {
  chainId: number;
  rpcUrl: string;
  queryFn: QueryFn;
  fetchImpl: typeof fetch;
  contracts: IndexedContract[];
  decoderByAddress: Map<string, Map<string, AbiEventDef>>;
  summary: IndexCycleSummary;
  /** #1267: beacon API base URL; absent = skip CL size. */
  beaconUrl?: string | null;
}

/**
 * Index blocks, transactions and logs for [fromBlock, toBlock] (#1143).
 * Shared by the tip-following cycle and the operator backfill. Never moves
 * the cursor. With `backfill`, the chain-state row is left alone and each block's parentHash must equal the
 * previous block's hash (a mismatch means the chain moved under the slice:
 * the slice fails and is retried by the caller).
 */
export async function indexRange(
  ctx: RangeContext,
  fromBlock: number,
  toBlock: number,
  opts: { backfill?: boolean } = {}
): Promise<{ ok: boolean; lastHash: string | null; error?: string }> {
  const { chainId, rpcUrl, queryFn, fetchImpl, contracts, decoderByAddress, summary, beaconUrl } = ctx;
  const fail = async (message: string) => {
    summary.errored++;
    if (!opts.backfill) await markChainErrored(queryFn, chainId, message);
    return { ok: false, lastHash: null, error: message };
  };

  // Blocks + transactions.
  let lastHash: string | null = null;
  for (let n = fromBlock; n <= toBlock; n++) {
    const blockRes = await jsonRpcCall(
      rpcUrl,
      'eth_getBlockByNumber',
      [`0x${n.toString(16)}`, true],
      fetchImpl
    );
    if (!blockRes.ok || !blockRes.result || typeof blockRes.result !== 'object') {
      return fail(`eth_getBlockByNumber(${n}) failed: ${blockRes.error ?? 'null block'}`);
    }
    const block = blockRes.result as any;
    const hash = typeof block.hash === 'string' && HEX_32_BYTES.test(block.hash)
      ? block.hash.toLowerCase()
      : null;
    const parentHash = typeof block.parentHash === 'string' && HEX_32_BYTES.test(block.parentHash)
      ? block.parentHash.toLowerCase()
      : null;
    if (!hash || !parentHash) {
      return fail(`block ${n} missing hash/parentHash`);
    }
    if (opts.backfill && lastHash !== null && parentHash !== lastHash) {
      return fail(`reorg inside range: block ${n} parentHash does not match block ${n - 1}`);
    }

    const txs = parseBlockTxs(block.transactions);
    const tsSec = parseHexBlockNumber(block.timestamp);
    // #1267: slot comes from the EL block itself (never guessed); CL size only
    // when a beacon API is configured. Failures stay NULL and never fail indexing.
    const slot = parseHexBlockNumber(block.slotNumber);
    const clSize = beaconUrl && slot !== null ? await fetchBeaconBlockSize(beaconUrl, slot, fetchImpl) : null;
    await queryFn(
      `INSERT INTO skynet.chain_blocks
         (chain_id, number, hash, parent_hash, timestamp, miner, tx_count, gas_used, size_bytes,
          gas_limit, blob_count, extra_data, slot, cl_size_bytes, indexed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
       ON CONFLICT (chain_id, number) DO UPDATE SET
         hash = EXCLUDED.hash, parent_hash = EXCLUDED.parent_hash,
         timestamp = EXCLUDED.timestamp, miner = EXCLUDED.miner,
         tx_count = EXCLUDED.tx_count, gas_used = EXCLUDED.gas_used,
         size_bytes = EXCLUDED.size_bytes,
         gas_limit = EXCLUDED.gas_limit, blob_count = EXCLUDED.blob_count,
         extra_data = EXCLUDED.extra_data, slot = EXCLUDED.slot,
         cl_size_bytes = EXCLUDED.cl_size_bytes,
         indexed_at = NOW()`,
      [
        chainId, n, hash, parentHash,
        tsSec !== null ? new Date(tsSec * 1000).toISOString() : null,
        sanitizeAddress(block.miner),
        txs.length,
        hexQuantityToDecimalString(block.gasUsed),
        blockSizeBytes(block.size),
        hexQuantityToDecimalString(block.gasLimit),
        blockBlobCount(block),
        typeof block.extraData === 'string' && /^0x[0-9a-fA-F]*$/.test(block.extraData) ? block.extraData : null,
        slot,
        clSize,
      ]
    );
    for (const tx of txs) {
      await queryFn(
        `INSERT INTO skynet.chain_transactions
           (chain_id, hash, block_number, from_address, to_address, value, gas, method_id, indexed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
         ON CONFLICT (chain_id, hash) DO UPDATE SET
           block_number = EXCLUDED.block_number, indexed_at = NOW()`,
        [chainId, tx.hash, n, tx.from, tx.to, tx.value, tx.gas, tx.methodId]
      );
    }
    summary.blocksIndexed++;
    summary.transactionsIndexed += txs.length;
    lastHash = hash;
  }

  // Logs for registered contracts over the same range (one RPC call).
  if (contracts.length > 0) {
    const logsRes = await jsonRpcCall(
      rpcUrl,
      'eth_getLogs',
      [
        {
          address: contracts.map((c) => c.address),
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: `0x${toBlock.toString(16)}`,
        },
      ],
      fetchImpl
    );
    if (!logsRes.ok) {
      return fail(`eth_getLogs failed: ${logsRes.error}`);
    }
    const logs = Array.isArray(logsRes.result) ? logsRes.result : [];
    for (const log of logs) {
      if (!log || typeof log !== 'object') continue;
      const l = log as any;
      if (l.removed === true) continue; // orphaned by a reorg — never store
      const txHash = typeof l.transactionHash === 'string' && HEX_32_BYTES.test(l.transactionHash)
        ? l.transactionHash.toLowerCase()
        : null;
      const logIndex = parseHexBlockNumber(l.logIndex);
      const blockNumber = parseHexBlockNumber(l.blockNumber);
      const address = sanitizeAddress(l.address);
      if (!txHash || logIndex === null || blockNumber === null || !address) continue;

      const topics: string[] = Array.isArray(l.topics)
        ? l.topics.filter((t: unknown) => typeof t === 'string')
        : [];
      const data = typeof l.data === 'string' ? l.data : '0x';

      let eventName: string | null = null;
      let decoded: string | null = null;
      const defs = decoderByAddress.get(address);
      const def = topics.length > 0 ? defs?.get(String(topics[0]).toLowerCase()) : undefined;
      if (def) {
        const event = decodeEventLog(def, topics, data);
        if (event) {
          eventName = event.name;
          decoded = JSON.stringify(event);
          summary.eventsDecoded++;
        }
      }

      await queryFn(
        `INSERT INTO skynet.chain_logs
           (chain_id, tx_hash, log_index, block_number, address,
            topic0, topic1, topic2, topic3, data, event_name, decoded, indexed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
         ON CONFLICT (chain_id, tx_hash, log_index) DO UPDATE SET
           block_number = EXCLUDED.block_number,
           event_name = EXCLUDED.event_name,
           decoded = EXCLUDED.decoded,
           indexed_at = NOW()`,
        [
          chainId, txHash, logIndex, blockNumber, address,
          topics[0] ?? null, topics[1] ?? null, topics[2] ?? null, topics[3] ?? null,
          data, eventName, decoded,
        ]
      );
      summary.logsIndexed++;
    }
  }

  return { ok: true, lastHash };
}

// ─────────────────────────────────────────────────────────────
// Read helpers for the API/UI
// ─────────────────────────────────────────────────────────────

/** Per-chain lag/health for /api/v1/chain/indexer/status and the dashboard. */
export async function getIndexerStatus(): Promise<{
  rows: ChainIndexerStateRow[];
  storageReady: boolean;
}> {
  try {
    const res = await query(
      `SELECT chain_id, last_indexed_block, last_indexed_hash, chain_tip,
              status, last_error, consecutive_failures, last_run_at, updated_at
         FROM skynet.chain_indexer_state
        ORDER BY chain_id`
    );
    return { rows: res.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

/** Registered decode contracts for /api/v1/chain/indexer/status. */
export async function getIndexedContracts(): Promise<{
  rows: IndexedContract[];
  storageReady: boolean;
}> {
  try {
    const res = await query(
      `SELECT id, chain_id, address, name, events, is_active
         FROM skynet.chain_indexer_contracts
        ORDER BY chain_id, id`
    );
    return { rows: res.rows.map(rowToContract), storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

export interface ChainLogFilters {
  chainId?: number;
  address?: string;
  event?: string;
  txHash?: string;
  fromBlock?: number;
  toBlock?: number;
  limit: number;
}

function buildLogWhere(filters: ChainLogFilters, decodedOnly: boolean): {
  where: string;
  params: unknown[];
} {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.chainId !== undefined) {
    params.push(filters.chainId);
    clauses.push(`chain_id = $${params.length}`);
  }
  if (filters.address) {
    params.push(filters.address.toLowerCase());
    clauses.push(`address = $${params.length}`);
  }
  if (filters.event) {
    params.push(filters.event);
    clauses.push(`event_name = $${params.length}`);
  }
  if (filters.txHash) {
    params.push(filters.txHash.toLowerCase());
    clauses.push(`tx_hash = $${params.length}`);
  }
  if (filters.fromBlock !== undefined) {
    params.push(filters.fromBlock);
    clauses.push(`block_number >= $${params.length}`);
  }
  if (filters.toBlock !== undefined) {
    params.push(filters.toBlock);
    clauses.push(`block_number <= $${params.length}`);
  }
  if (decodedOnly) clauses.push('event_name IS NOT NULL');
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

const LOG_COLUMNS = `chain_id, tx_hash, log_index, block_number, address,
  topic0, topic1, topic2, topic3, data, event_name, decoded, indexed_at`;

/** Decoded events (event_name IS NOT NULL) for /api/v1/chain/events. */
export async function queryChainEvents(filters: ChainLogFilters): Promise<{
  rows: any[];
  storageReady: boolean;
}> {
  const { where, params } = buildLogWhere(filters, true);
  params.push(filters.limit);
  try {
    const res = await query(
      `SELECT ${LOG_COLUMNS} FROM skynet.chain_logs ${where}
        ORDER BY block_number DESC, log_index DESC
        LIMIT $${params.length}`,
      params
    );
    return { rows: res.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

/** All stored logs (decoded or not) for /api/v1/chain/logs. */
export async function queryChainLogs(filters: ChainLogFilters): Promise<{
  rows: any[];
  storageReady: boolean;
}> {
  const { where, params } = buildLogWhere(filters, false);
  params.push(filters.limit);
  try {
    const res = await query(
      `SELECT ${LOG_COLUMNS} FROM skynet.chain_logs ${where}
        ORDER BY block_number DESC, log_index DESC
        LIMIT $${params.length}`,
      params
    );
    return { rows: res.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

// ─────────────────────────────────────────────────────────────
// Scheduler — background job (services/background-jobs.ts)
// ─────────────────────────────────────────────────────────────

/**
 * XDPoS V2 extraData holds the full QC (every signature): 10-60 KB per block on PQ chains,
 * which filled the 55 GB DB volume in 10 days. Only the newest <=500 blocks are ever decoded
 * (/api/v1/chain/blocks); older rows are read for the 66-char prefix only (stats-payload).
 * So past the keep window, cut extra_data to that prefix. Block rows are never deleted.
 */
export const EXTRA_DATA_KEEP_HOURS = Number(process.env.CHAIN_BLOCKS_EXTRA_KEEP_HOURS || 24);
// Each chain's last `windowBlocks` below the indexer cursor, in PK ranges of `chunk` (index scans,
// no full-table scan: the first version hit statement_timeout every hour). 100k blocks is ~55 h at 2 s,
// so every block is visited while it ages past the keep window. octet_length reads the TOAST
// header instead of detoasting 50 KB values; extraData is hex, so octets == chars.
// ponytail: fixed window; a chain stalled >55 h and resumed would leave a gap untrimmed until a manual pass.
export async function trimOldExtraData(
  queryFn: QueryFn = query, keepHours = EXTRA_DATA_KEEP_HOURS, windowBlocks = 100_000, chunk = 2_000,
): Promise<number> {
  const { rows } = await queryFn(`SELECT chain_id, last_indexed_block FROM skynet.chain_indexer_state WHERE last_indexed_block >= 0`);
  let total = 0;
  for (const r of rows) {
    const hi = Number(r.last_indexed_block);
    for (let a = Math.max(0, hi - windowBlocks); a <= hi; a += chunk) {
      const res: any = await queryFn(
        `UPDATE skynet.chain_blocks SET extra_data = LEFT(extra_data, 66)
          WHERE chain_id = $1 AND number BETWEEN $2 AND $3
            AND timestamp < now() - make_interval(hours => $4) AND octet_length(extra_data) > 66`,
        [r.chain_id, a, a + chunk - 1, keepHours]
      );
      total += Number(res.rowCount ?? 0);
    }
  }
  return total;
}

let _indexerInterval: NodeJS.Timeout | null = null;
let _bootTimeout: NodeJS.Timeout | null = null;
let _lastTrimAt = 0;

export function startChainIndexer(intervalMs = 30_000): void {
  if (_indexerInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    runChainIndexer()
      .then(async () => {
        if (Date.now() - _lastTrimAt < 3_600_000) return; // hourly
        _lastTrimAt = Date.now();
        // Housekeeping: a trim failure must not mark the indexer cycle failed.
        try {
          const n = await trimOldExtraData();
          if (n) logger.info('[ChainIndexer] trimmed old extra_data', { rows: n });
        } catch (err) {
          logger.warn('[ChainIndexer] extra_data trim failed', { error: String((err as Error)?.message ?? err).slice(0, 200) });
        }
      })
      .then(() => reportJobRun('ChainIndexer', true))
      .catch((err) => {
        reportJobRun('ChainIndexer', false, err);
        logger.error('[ChainIndexer] cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 30_000);
  _indexerInterval = setInterval(run, intervalMs);
  logger.info(`[ChainIndexer] indexer started, interval=${intervalMs}ms`);
}

export function stopChainIndexer(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_indexerInterval) {
    clearInterval(_indexerInterval);
    _indexerInterval = null;
  }
}

/** #1267: newest-first block rows for /api/v1/chain/blocks. */
export async function queryChainBlocks(chainId: number, limit: number): Promise<{
  rows: any[];
  storageReady: boolean;
}> {
  try {
    const res = await query(
      `SELECT number, hash, timestamp, miner, tx_count, gas_used, gas_limit, blob_count,
              extra_data, slot, size_bytes, cl_size_bytes
         FROM skynet.chain_blocks WHERE chain_id = $1
          AND ($3::bigint IS NULL OR timestamp >= to_timestamp($3))
        ORDER BY number DESC LIMIT $2`,
      [chainId, limit, getChainConfig(chainId).genesisTimestamp ?? null]
    );
    return { rows: res.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err) && err?.code !== '42703') throw err; // 42703 = migration 304 not applied
    return { rows: [], storageReady: false };
  }
}
