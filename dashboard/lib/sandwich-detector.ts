/**
 * Sandwich-attack heuristic detection on XDC DEX swaps (Issue #744).
 *
 * Scans trailing blocks (eth_getBlockByNumber with full transactions) for
 * Uniswap-V2-style router swap calldata and flags the classic MEV sandwich
 * pattern inside a single block:
 *
 *   frontrun  attacker swaps in direction D of a pair
 *   victim    a different sender swaps in the SAME direction D
 *   backrun   the SAME attacker swaps in the OPPOSITE direction
 *
 * Detection is heuristic — calldata tells us the swap path and direction but
 * not executed amounts (that would need receipts/traces), so each finding
 * carries a 0–100 confidence score built from structural and gas-price
 * signals:
 *
 *   +50  structural bracket (same pair, attacker legs on both sides)
 *   +20  frontrun gas price >= victim gas price (priority bidding)
 *   +10  backrun gas price  <= victim gas price
 *   +20  exclusive bracket (no other same-pair swap between the legs)
 *
 * Findings at or above SANDWICH_MIN_CONFIDENCE (default 60) are persisted to
 * skynet.sandwich_attacks (migration 178) and alerted. When
 * SANDWICH_WATCHED_ROUTERS (comma-separated addresses) is set, only swaps
 * sent to those routers are considered; otherwise any transaction carrying a
 * recognized router swap selector is a candidate.
 *
 * Pure decoder/detector functions are exported for unit tests; RPC/DB
 * orchestration lives in scanSandwichAttacks(). Everything degrades
 * gracefully: RPC failures yield { ok: false } and a missing migration 178
 * serves scan-only data with persisted: false.
 *
 * Caveat: heuristics produce evidence for operators, not proof. Legitimate
 * market-making and arbitrage can resemble the bracket pattern — treat
 * low-confidence rows as leads, not verdicts.
 */

import { queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { getRpcUrl, type XdcNetwork } from '@/lib/rpc';
import { normalizeFromAddr, normalizeTxHash, parseQuantity, parseWei } from '@/lib/mempool';
import { normalizeAddress, toXdcAddress } from '@/lib/sealing-accountability';

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

/** Sentinel for the native token leg (XDC) of a swap path. */
export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';

/** One decoded router swap inside a block. */
export interface SwapTx {
  hash: string;
  /** Sender, lowercase 0x form (null when unparseable). */
  from: string | null;
  /** Router contract the swap was sent to (null when unparseable). */
  to: string | null;
  /** Gas price as decimal string (null treated as 0 in comparisons). */
  gasPriceWei: string | null;
  /** Inclusion index within the block. */
  position: number;
  blockNumber: number;
  /** Path start token (lowercase 0x address, NATIVE_TOKEN for the XDC leg). */
  tokenIn: string;
  /** Path end token. */
  tokenOut: string;
  /** amountIn as decimal string when decodable from calldata. */
  amountIn: string | null;
  /** Canonical unordered pair key: the two endpoint addresses, sorted. */
  pairKey: string;
  /** 'forward' = low address → high address within the pair key. */
  direction: 'forward' | 'reverse';
  /** 4-byte selector (0x + 8 hex) that identified the swap. */
  methodId: string;
}

export interface SandwichEvent {
  /** Attacker address (sender of both bracket legs), lowercase 0x form. */
  attacker: string;
  xdcAttacker: string;
  /** Victim sender, lowercase 0x form (null when unparseable). */
  victim: string | null;
  blockNumber: number;
  frontrunTxHash: string;
  victimTxHash: string;
  backrunTxHash: string;
  pairKey: string;
  /** 0–100 heuristic confidence. */
  confidence: number;
  severity: 'critical' | 'warning';
  details: Record<string, unknown>;
  detectedAt?: string;
}

export interface SandwichFilters {
  limit?: number;
  offset?: number;
  /** Attacker OR victim address (0x/xdc, case-insensitive). */
  address?: string;
  /** Only findings at or above this confidence. */
  minConfidence?: number;
  sinceBlock?: number;
}

// ──────────────────────────────────────────────────────────────
// Tuning (env-overridable)
// ──────────────────────────────────────────────────────────────

/** Trailing blocks fetched per scan. */
export const SANDWICH_SCAN_BLOCKS = parseInt(process.env.SANDWICH_SCAN_BLOCKS || '10', 10);
/** Minimum confidence for a finding to be persisted/alerted. */
export const SANDWICH_MIN_CONFIDENCE = parseInt(process.env.SANDWICH_MIN_CONFIDENCE || '60', 10);
/** Confidence at or above which a finding is critical. */
export const SANDWICH_CRITICAL_CONFIDENCE = parseInt(
  process.env.SANDWICH_CRITICAL_CONFIDENCE || '80',
  10,
);

/** Optional allow-list of DEX router addresses; empty = watch every contract. */
export const SANDWICH_WATCHED_ROUTERS: string[] = (process.env.SANDWICH_WATCHED_ROUTERS || '')
  .split(',')
  .map((a) => normalizeAddress(a.trim()))
  .filter((a): a is string => a !== null);

// ──────────────────────────────────────────────────────────────
// Calldata decoding (unit-tested without IO)
// ──────────────────────────────────────────────────────────────

interface SelectorSpec {
  /** Word index holding the byte offset of the path array. */
  pathOffsetWord: number;
  /** Word index holding amountIn (null when it arrives as msg.value). */
  amountInWord: number | null;
  /** Path implicitly starts at the native token (swap*ETHForTokens). */
  ethIn: boolean;
  /** Path implicitly ends at the native token (swap*TokensForETH). */
  ethOut: boolean;
}

/** Uniswap V2-style router swap selectors, including fee-on-transfer variants. */
const SWAP_SELECTORS: Record<string, SelectorSpec> = {
  '0x38ed1739': { pathOffsetWord: 2, amountInWord: 0, ethIn: false, ethOut: false }, // swapExactTokensForTokens
  '0x8803dbee': { pathOffsetWord: 2, amountInWord: 1, ethIn: false, ethOut: false }, // swapTokensForExactTokens
  '0x5c11d795': { pathOffsetWord: 2, amountInWord: 0, ethIn: false, ethOut: false }, // swapExactTokensForTokensSupportingFeeOnTransferTokens
  '0x7ff36ab5': { pathOffsetWord: 1, amountInWord: null, ethIn: true, ethOut: false }, // swapExactETHForTokens
  '0xb6f9de95': { pathOffsetWord: 1, amountInWord: null, ethIn: true, ethOut: false }, // swapExactETHForTokensSupportingFeeOnTransferTokens
  '0x18cbafe5': { pathOffsetWord: 2, amountInWord: 0, ethIn: false, ethOut: true }, // swapExactTokensForETH
  '0x4a25d94a': { pathOffsetWord: 2, amountInWord: 1, ethIn: false, ethOut: true }, // swapTokensForExactETH
  '0x791ac947': { pathOffsetWord: 2, amountInWord: 0, ethIn: false, ethOut: true }, // swapExactTokensForETHSupportingFeeOnTransferTokens
};

const ADDR_RE = /^0x[0-9a-f]{40}$/;
/** Path arrays longer than this are malformed/hostile, not real routes. */
const MAX_PATH_LENGTH = 8;

export interface DecodedSwap {
  methodId: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: string | null;
}

/**
 * Decode Uniswap V2-style router swap calldata into its path endpoints.
 * Returns null for unrecognized selectors, truncated calldata, malformed
 * offsets, or implausible path lengths — hostile input must never throw.
 */
export function decodeSwapCall(input: unknown): DecodedSwap | null {
  if (typeof input !== 'string') return null;
  const hex = input.toLowerCase().replace(/^0x/, '');
  if (hex.length < 8 || !/^[0-9a-f]+$/.test(hex)) return null;

  const methodId = `0x${hex.slice(0, 8)}`;
  const spec = SWAP_SELECTORS[methodId];
  if (!spec) return null;

  const args = hex.slice(8);
  const wordAt = (index: number): string | null => {
    const start = index * 64;
    return start + 64 <= args.length ? args.slice(start, start + 64) : null;
  };

  const offsetWord = wordAt(spec.pathOffsetWord);
  if (offsetWord === null) return null;
  const pathByteOffset = parseInt(offsetWord, 16);
  if (!Number.isSafeInteger(pathByteOffset)) return null;
  const pathStart = pathByteOffset * 2;
  if (pathStart + 64 > args.length) return null;

  const pathLength = parseInt(args.slice(pathStart, pathStart + 64), 16);
  if (!Number.isSafeInteger(pathLength) || pathLength < 2 || pathLength > MAX_PATH_LENGTH) {
    return null;
  }
  if (pathStart + 64 + pathLength * 64 > args.length) return null;

  const path: string[] = [];
  for (let i = 0; i < pathLength; i++) {
    const word = args.slice(pathStart + 64 + i * 64, pathStart + 128 + i * 64);
    const addr = `0x${word.slice(24)}`;
    if (!ADDR_RE.test(addr)) return null;
    path.push(addr);
  }

  let amountIn: string | null = null;
  if (spec.amountInWord !== null) {
    const amountWord = wordAt(spec.amountInWord);
    if (amountWord !== null) {
      try {
        amountIn = BigInt(`0x${amountWord}`).toString(10);
      } catch {
        amountIn = null;
      }
    }
  }

  return {
    methodId,
    tokenIn: spec.ethIn ? NATIVE_TOKEN : path[0]!,
    tokenOut: spec.ethOut ? NATIVE_TOKEN : path[path.length - 1]!,
    amountIn,
  };
}

/** Canonical unordered pair key for two token endpoints. */
export function pairKeyOf(a: string, b: string): string {
  return a <= b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Extract router swaps from an eth_getBlockByNumber(fullTx=true) result.
 * Returns null for pending/malformed blocks. When `watchedRouters` is
 * non-empty, only swaps sent to those contracts are returned.
 */
export function parseBlockSwaps(
  raw: unknown,
  watchedRouters: string[] = SANDWICH_WATCHED_ROUTERS,
): { blockNumber: number; swaps: SwapTx[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const blockNumber = parseQuantity(b.number);
  if (blockNumber === null) return null;
  if (!normalizeTxHash(b.hash)) return null; // pending block

  const watched = new Set(watchedRouters);
  const swaps: SwapTx[] = [];
  if (Array.isArray(b.transactions)) {
    let position = 0;
    for (const rawTx of b.transactions) {
      const txIndex = position++;
      if (!rawTx || typeof rawTx !== 'object') continue;
      const t = rawTx as Record<string, unknown>;
      const hash = normalizeTxHash(t.hash);
      if (!hash) continue;

      const to = normalizeFromAddr(t.to);
      if (watched.size > 0 && (!to || !watched.has(to))) continue;

      const decoded = decodeSwapCall(t.input ?? t.data);
      if (!decoded) continue;

      swaps.push({
        hash,
        from: normalizeFromAddr(t.from),
        to,
        gasPriceWei: parseWei(t.gasPrice),
        position: txIndex,
        blockNumber,
        tokenIn: decoded.tokenIn,
        tokenOut: decoded.tokenOut,
        amountIn: decoded.amountIn,
        pairKey: pairKeyOf(decoded.tokenIn, decoded.tokenOut),
        direction: decoded.tokenIn <= decoded.tokenOut ? 'forward' : 'reverse',
        methodId: decoded.methodId,
      });
    }
  }

  return { blockNumber, swaps };
}

// ──────────────────────────────────────────────────────────────
// Detection (unit-tested without IO)
// ──────────────────────────────────────────────────────────────

function gasOf(tx: { gasPriceWei: string | null }): bigint {
  if (!tx.gasPriceWei) return 0n;
  try {
    return BigInt(tx.gasPriceWei);
  } catch {
    return 0n;
  }
}

/**
 * Flag sandwich patterns among the swaps of ONE block. For each unordered
 * pair, an event is recorded when one sender's same-direction leg precedes
 * a different sender's swap and that sender's opposite-direction leg follows
 * it. One event per victim transaction (the highest-confidence bracket);
 * findings below minConfidence are dropped.
 */
export function detectSandwiches(
  swaps: SwapTx[],
  minConfidence: number = SANDWICH_MIN_CONFIDENCE,
): SandwichEvent[] {
  const byPair = new Map<string, SwapTx[]>();
  for (const swap of swaps) {
    const group = byPair.get(swap.pairKey) ?? [];
    group.push(swap);
    byPair.set(swap.pairKey, group);
  }

  // One event per victim tx, keeping the highest-confidence bracket.
  const byVictim = new Map<string, SandwichEvent>();

  for (const group of byPair.values()) {
    if (group.length < 3) continue;
    const ordered = [...group].sort((a, b) => a.position - b.position);

    const senders = new Set(ordered.map((s) => s.from).filter((f): f is string => f !== null));
    for (const attacker of senders) {
      const legs = ordered.filter((s) => s.from === attacker);
      const others = ordered.filter((s) => s.from !== attacker);
      if (legs.length < 2 || others.length === 0) continue;

      for (const victim of others) {
        // Tightest bracket: latest same-direction leg before the victim,
        // earliest opposite-direction leg after it.
        const frontrun = [...legs]
          .filter((l) => l.position < victim.position && l.direction === victim.direction)
          .pop();
        const backrun = legs.find(
          (l) => l.position > victim.position && l.direction !== victim.direction,
        );
        if (!frontrun || !backrun) continue;

        const exclusive = ordered.every(
          (s) =>
            s.hash === frontrun.hash ||
            s.hash === victim.hash ||
            s.hash === backrun.hash ||
            s.position <= frontrun.position ||
            s.position >= backrun.position,
        );

        let confidence = 50;
        if (gasOf(frontrun) >= gasOf(victim)) confidence += 20;
        if (gasOf(backrun) <= gasOf(victim)) confidence += 10;
        if (exclusive) confidence += 20;
        if (confidence < minConfidence) continue;

        const event: SandwichEvent = {
          attacker,
          xdcAttacker: toXdcAddress(attacker),
          victim: victim.from,
          blockNumber: victim.blockNumber,
          frontrunTxHash: frontrun.hash,
          victimTxHash: victim.hash,
          backrunTxHash: backrun.hash,
          pairKey: victim.pairKey,
          confidence,
          severity: confidence >= SANDWICH_CRITICAL_CONFIDENCE ? 'critical' : 'warning',
          details: {
            tokenIn: victim.tokenIn,
            tokenOut: victim.tokenOut,
            direction: victim.direction,
            frontrunGasPriceWei: frontrun.gasPriceWei ?? '0',
            victimGasPriceWei: victim.gasPriceWei ?? '0',
            backrunGasPriceWei: backrun.gasPriceWei ?? '0',
            frontrunPosition: frontrun.position,
            victimPosition: victim.position,
            backrunPosition: backrun.position,
            victimAmountIn: victim.amountIn,
            exclusiveBracket: exclusive,
            router: victim.to,
          },
        };

        const existing = byVictim.get(victim.hash);
        if (!existing || event.confidence > existing.confidence) {
          byVictim.set(victim.hash, event);
        }
      }
    }
  }

  // Deterministic ordering: block, then victim position (via details).
  return [...byVictim.values()].sort(
    (a, b) =>
      a.blockNumber - b.blockNumber ||
      (a.details.victimPosition as number) - (b.details.victimPosition as number) ||
      a.victimTxHash.localeCompare(b.victimTxHash),
  );
}

// ──────────────────────────────────────────────────────────────
// IO: fetch blocks, persist events, alert on new ones
// ──────────────────────────────────────────────────────────────

interface SandwichRow {
  id: string;
  attacker: string;
  victim: string;
  block_number: string;
  frontrun_tx_hash: string;
  victim_tx_hash: string;
  backrun_tx_hash: string;
  pair_key: string;
  confidence: number;
  severity: 'critical' | 'warning';
  details: Record<string, unknown> | string;
  detected_at: string;
}

interface RPCResponse {
  result?: unknown;
  error?: { code: number; message: string };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

async function rpcCall(rpcUrl: string, method: string, params: unknown[] = []): Promise<unknown> {
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data: RPCResponse = await res.json();
    if (data.error) {
      logger.warn('[Sandwich] RPC error', { method, message: data.error.message });
      return null;
    }
    return data.result ?? null;
  } catch (error) {
    logger.warn('[Sandwich] RPC failed', {
      method,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Persist sandwich findings; idempotent via the
 * (block_number, frontrun, victim, backrun) unique key. Victim-less senders
 * persist as ''. Returns only newly inserted events.
 */
export async function recordSandwichEvents(events: SandwichEvent[]): Promise<SandwichEvent[]> {
  const inserted: SandwichEvent[] = [];
  for (const event of events) {
    const rows = await queryAll<{ id: string }>(
      `INSERT INTO skynet.sandwich_attacks
         (attacker, victim, block_number, frontrun_tx_hash, victim_tx_hash,
          backrun_tx_hash, pair_key, confidence, severity, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       ON CONFLICT ON CONSTRAINT sandwich_attacks_unique DO NOTHING
       RETURNING id`,
      [
        event.attacker,
        event.victim ?? '',
        event.blockNumber,
        event.frontrunTxHash,
        event.victimTxHash,
        event.backrunTxHash,
        event.pairKey,
        event.confidence,
        event.severity,
        JSON.stringify(event.details ?? {}),
      ],
    );
    if (rows.length > 0) inserted.push(event);
  }
  return inserted;
}

function describeEvent(event: SandwichEvent): { title: string; description: string } {
  const d = event.details;
  return {
    title: `Sandwich attack: ${event.xdcAttacker} bracketed a DEX swap in block #${event.blockNumber}`,
    description:
      `Heuristic sandwich pattern (confidence ${event.confidence}/100) in block ` +
      `#${event.blockNumber}: ${event.xdcAttacker} (${event.attacker}) front-ran swap ` +
      `${event.victimTxHash} with ${event.frontrunTxHash} and closed with ` +
      `${event.backrunTxHash} on pair ${event.pairKey} (direction ${d.direction}, ` +
      `positions ${d.frontrunPosition}/${d.victimPosition}/${d.backrunPosition}). ` +
      `Gas prices (wei): frontrun ${d.frontrunGasPriceWei}, victim ${d.victimGasPriceWei}, ` +
      `backrun ${d.backrunGasPriceWei}.`,
  };
}

/** Emit an alert for one newly recorded finding via the single delivery stage (#498). */
async function sendSandwichAlert(event: SandwichEvent): Promise<void> {
  const { title, description } = describeEvent(event);
  try {
    const { deliverAlert } = await import('./alert-delivery');
    await deliverAlert({
      id: event.blockNumber,
      node_id: '',
      type: 'dex_sandwich_attack',
      severity: event.severity,
      title,
      description,
      detected_at: new Date().toISOString(),
      status: 'active',
    });
  } catch (error) {
    logger.error('[Sandwich] Failed to deliver alert', {
      message: (error as Error)?.message,
    });
  }
}

export interface SandwichScanResult {
  ok: boolean;
  network: XdcNetwork;
  scannedBlocks: number;
  swapsObserved: number;
  detected: SandwichEvent[];
  /** Subset of `detected` that was newly persisted (and alerted). */
  newEvents: SandwichEvent[];
  /** false when persistence was unavailable (e.g. migration 178 not applied). */
  persisted: boolean;
  error?: string;
}

/**
 * Fetch the trailing `blockWindow` blocks for a network, decode router
 * swaps, run the heuristic detector, persist new findings and alert on
 * them. Safe to call from a route or cron; never throws on RPC/DB trouble.
 */
export async function scanSandwichAttacks(
  network: XdcNetwork = 'mainnet',
  options: { blockWindow?: number; minConfidence?: number; watchedRouters?: string[] } = {},
): Promise<SandwichScanResult> {
  const blockWindow = Math.max(options.blockWindow ?? SANDWICH_SCAN_BLOCKS, 1);
  const base: SandwichScanResult = {
    ok: false,
    network,
    scannedBlocks: 0,
    swapsObserved: 0,
    detected: [],
    newEvents: [],
    persisted: true,
  };

  const rpcUrl = getRpcUrl(network);
  const latestRaw = await rpcCall(rpcUrl, 'eth_blockNumber');
  const latest = parseQuantity(latestRaw);
  if (latest === null || latest <= 0) {
    return { ...base, error: 'eth_blockNumber unavailable' };
  }

  const from = Math.max(latest - blockWindow + 1, 0);
  const rawBlocks = await Promise.all(
    Array.from({ length: latest - from + 1 }, (_, i) =>
      rpcCall(rpcUrl, 'eth_getBlockByNumber', [`0x${(from + i).toString(16)}`, true]),
    ),
  );
  const blocks = rawBlocks
    .map((raw) => parseBlockSwaps(raw, options.watchedRouters))
    .filter((b): b is { blockNumber: number; swaps: SwapTx[] } => b !== null);
  if (blocks.length === 0) {
    return { ...base, error: 'no blocks fetched' };
  }

  const detected: SandwichEvent[] = [];
  let swapsObserved = 0;
  for (const block of blocks) {
    swapsObserved += block.swaps.length;
    detected.push(...detectSandwiches(block.swaps, options.minConfidence));
  }
  detected.sort(
    (a, b) =>
      a.blockNumber - b.blockNumber ||
      (a.details.victimPosition as number) - (b.details.victimPosition as number) ||
      a.victimTxHash.localeCompare(b.victimTxHash),
  );

  if (detected.length === 0) {
    return { ...base, ok: true, scannedBlocks: blocks.length, swapsObserved };
  }

  try {
    const newEvents = await recordSandwichEvents(detected);
    for (const event of newEvents) {
      logger.warn('[Sandwich] Finding recorded', {
        attacker: event.attacker,
        blockNumber: event.blockNumber,
        victimTxHash: event.victimTxHash,
        confidence: event.confidence,
      });
      await sendSandwichAlert(event);
    }
    return { ...base, ok: true, scannedBlocks: blocks.length, swapsObserved, detected, newEvents };
  } catch (error) {
    logger.warn('[Sandwich] Persistence unavailable, serving scan-only data', {
      message: (error as Error)?.message,
    });
    return {
      ...base,
      ok: true,
      scannedBlocks: blocks.length,
      swapsObserved,
      detected,
      newEvents: [],
      persisted: false,
    };
  }
}

/**
 * List recorded sandwich findings, newest first. Returns null when the
 * sandwich_attacks table has not been migrated yet, so callers can answer
 * with a graceful "persistence unavailable" payload instead of a 500.
 */
export async function listSandwichAttacks(
  filters: SandwichFilters = {},
): Promise<{ events: SandwichEvent[]; total: number } | null> {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.address) {
    params.push(normalizeAddress(filters.address));
    where.push(`(attacker = $${params.length} OR victim = $${params.length})`);
  }
  if (filters.minConfidence != null) {
    params.push(filters.minConfidence);
    where.push(`confidence >= $${params.length}`);
  }
  if (filters.sinceBlock != null) {
    params.push(filters.sinceBlock);
    where.push(`block_number >= $${params.length}`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  try {
    const rows = await queryAll<SandwichRow & { total_count: string }>(
      `SELECT id, attacker, victim, block_number, frontrun_tx_hash, victim_tx_hash,
              backrun_tx_hash, pair_key, confidence, severity, details,
              detected_at, COUNT(*) OVER () AS total_count
       FROM skynet.sandwich_attacks
       ${whereClause}
       ORDER BY block_number DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      events: rows.map((r) => ({
        attacker: r.attacker,
        xdcAttacker: toXdcAddress(r.attacker),
        victim: r.victim === '' ? null : r.victim,
        blockNumber: Number(r.block_number),
        frontrunTxHash: r.frontrun_tx_hash,
        victimTxHash: r.victim_tx_hash,
        backrunTxHash: r.backrun_tx_hash,
        pairKey: r.pair_key,
        confidence: Number(r.confidence),
        severity: r.severity,
        details: typeof r.details === 'string' ? JSON.parse(r.details) : (r.details ?? {}),
        detectedAt: r.detected_at,
      })),
      total: rows.length > 0 ? Number(rows[0]?.total_count ?? 0) : 0,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

export interface SandwichSummary {
  attacksLast24h: number;
  criticalLast24h: number;
  distinctAttackersLast24h: number;
  totalAttacks: number;
}

/** Finding counters; null when the table is not migrated yet. */
export async function summarizeSandwichAttacks(): Promise<SandwichSummary | null> {
  try {
    const rows = await queryAll<{
      attacks_last_24h: string;
      critical_last_24h: string;
      distinct_attackers_last_24h: string;
      total_attacks: string;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours') AS attacks_last_24h,
        COUNT(*) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours' AND severity = 'critical') AS critical_last_24h,
        COUNT(DISTINCT attacker) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours') AS distinct_attackers_last_24h,
        COUNT(*) AS total_attacks
      FROM skynet.sandwich_attacks
    `);
    const row = rows[0];
    return {
      attacksLast24h: Number(row?.attacks_last_24h ?? 0),
      criticalLast24h: Number(row?.critical_last_24h ?? 0),
      distinctAttackersLast24h: Number(row?.distinct_attackers_last_24h ?? 0),
      totalAttacks: Number(row?.total_attacks ?? 0),
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}
