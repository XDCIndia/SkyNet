import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { query } from '@/lib/db';
import { getRpcUrl, resolveNetwork, type XdcNetwork } from '@/lib/rpc';
import { resolveNames, normalizeAddress } from '@/lib/name-resolver';

// Per-network in-memory cache so mainnet + apothem responses don't collide.
const cacheByNetwork: Map<XdcNetwork, { data: any; timestamp: number }> = new Map();
const CACHE_TTL_MS = 5000; // 5 seconds

// In-flight dedup: collapses concurrent cache-miss requests for the same network
// into a single RPC fan-out instead of N independent ones (#281).
const inflight = new Map<XdcNetwork, Promise<any>>();

async function rpcCall(rpcUrl: string, method: string, params: any[] = []) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

  if (!res.ok) {
    throw new Error(`RPC error: ${res.status}`);
  }

  const data = await res.json();

  if (data.error) {
    throw new Error(`RPC error: ${data.error.message}`);
  }

  return data.result;
}

function formatGwei(hexValue: string): string {
  const wei = parseInt(hexValue, 16);
  const gwei = wei / 1e9;
  return `${gwei.toFixed(2)} Gwei`;
}

function formatNumber(num: number): string {
  return num.toLocaleString();
}

function timeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() / 1000) - timestamp);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

/**
 * Core stats fetch — isolated so in-flight dedup can share one Promise across
 * concurrent callers that all miss the cache at the same time (#281).
 */
async function fetchStats(network: XdcNetwork, rpcUrl: string): Promise<any> {
  // Get active nodes count from database (filtered by network if provided)
    const nodesResult = await query(
      `SELECT COUNT(*) as count FROM skynet.nodes WHERE is_active = true AND ($1::text IS NULL OR network = $1)`,
      [network]
    );
    const activeNodes = parseInt(nodesResult.rows[0]?.count || '0');

    // Fetch latest block
    const blockNumHex = await rpcCall(rpcUrl, 'eth_blockNumber');
    const blockNum = parseInt(blockNumHex, 16);
    const latestBlock = await rpcCall(rpcUrl, 'eth_getBlockByNumber', [blockNumHex, true]);

    // Fetch gas price
    const gasPriceHex = await rpcCall(rpcUrl, 'eth_gasPrice');
    const gasPrice = formatGwei(gasPriceHex);

    // Difficulty comes from the block we already fetched above — no need for a
    // second eth_getBlockByNumber round-trip.
    const difficulty = parseInt(latestBlock?.difficulty || '1', 16).toString();

    // Get last 50 blocks for charts (#104 — live block time chart window)
    const blocks: any[] = [];
    const blockTimes: number[] = [];
    const txsPerBlock: number[] = [];
    const gasPerBlock: number[] = [];
    const lastBlocks: any[] = [];

    // Fetch blocks in parallel for better performance
    const blockPromises = [];
    for (let i = 0; i < 50; i++) {
      const bn = '0x' + (blockNum - i).toString(16);
      blockPromises.push(
        rpcCall(rpcUrl, 'eth_getBlockByNumber', [bn, false]).then(b => ({ index: i, block: b }))
      );
    }

    const blockResults = await Promise.all(blockPromises);
    // Sort by block number descending (newest first)
    blockResults.sort((a, b) => b.index - a.index);

    for (const { index, block } of blockResults) {
      if (!block) continue;
      
      const timestamp = parseInt(block.timestamp, 16);
      const txCount = (block.transactions || []).length;
      const gasUsed = parseInt(block.gasUsed, 16);
      const gasLimit = parseInt(block.gasLimit, 16);
      
      blocks.push({
        number: parseInt(block.number, 16),
        timestamp,
        txCount,
        gasUsed,
        gasLimit,
        hash: block.hash,
        miner: block.miner || block.coinbase,
      });
    }

    // Calculate block times (absolute diff between consecutive blocks)
    for (let i = 1; i < blocks.length; i++) {
      const timeDiff = Math.abs(blocks[i].timestamp - blocks[i - 1].timestamp);
      // Cap at 60 seconds to handle outliers
      const cappedDiff = Math.min(timeDiff, 60);
      blockTimes.push(cappedDiff);
      txsPerBlock.push(blocks[i].txCount);
      gasPerBlock.push(blocks[i].gasUsed);
    }

    // Calculate average block time (filter out zero values)
    const validBlockTimes = blockTimes.filter(t => t > 0);
    const avgBlockTime = validBlockTimes.length > 0
      ? validBlockTimes.reduce((a, b) => a + b, 0) / validBlockTimes.length
      : 2.0;

    // Resolve miner addresses to friendly names (static map for now; on-chain in Phase 2)
    const minerAddrs = blocks.map((b) => b.miner).filter(Boolean);
    const minerNames = await resolveNames(minerAddrs, network);

    // Build last blocks array (most recent first)
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      const fullMiner = b.miner || null;
      const minerName = fullMiner ? minerNames.get(normalizeAddress(fullMiner)) ?? null : null;
      lastBlocks.push({
        number: b.number,
        hash: b.hash,
        txCount: b.txCount,
        gasUsed: b.gasUsed,
        gasLimit: b.gasLimit,
        time: timeAgo(b.timestamp),
        miner: fullMiner ? `${fullMiner.slice(0, 11)}...` : 'Unknown',
        minerAddress: fullMiner,
        minerName,
      });
    }

    // Calculate TPS from recent blocks
    const recentTxCount = txsPerBlock.slice(-10).reduce((a, b) => a + b, 0);
    const tps = avgBlockTime > 0 ? (recentTxCount / 10 / avgBlockTime) : 0;

    // Get pending transactions count (if available)
    let pendingTxs = 0;
    try {
      const pendingCount = await rpcCall(rpcUrl, 'eth_getBlockTransactionCountByNumber', ['pending']);
      pendingTxs = parseInt(pendingCount, 16);
    } catch (e) {
      // Pending count may not be available on all nodes
    }

    // Calculate epoch info (XDC has 900-block epochs)
    const EPOCH_BLOCKS = 900;
    const epochNumber = Math.floor(blockNum / EPOCH_BLOCKS);
    const epochProgress = blockNum % EPOCH_BLOCKS;
    const blocksRemaining = EPOCH_BLOCKS - epochProgress;
    const epochProgressPercent = Math.round((epochProgress / EPOCH_BLOCKS) * 100);

    // XDPoS consensus round (#104 — epoch ring shows current round).
    // Best effort: not every endpoint exposes the XDPoS namespace.
    let round = 0;
    try {
      const mnInfo = await rpcCall(rpcUrl, 'XDPoS_getMasternodesByNumber', ['latest']);
      round = parseInt(mnInfo?.Round) || 0;
    } catch {
      // Round unavailable — ring still renders with epoch/block data
    }

    // Estimate time to next epoch
    const secondsToNextEpoch = blocksRemaining * avgBlockTime;

    // Total transactions (approximation from block)
    const totalTransactions = parseInt(latestBlock?.totalDifficulty || '0', 16) || 0;

    const result = {
      network,
      bestBlock: blockNum,
      avgBlockTime: parseFloat(avgBlockTime.toFixed(2)),
      gasPrice,
      gasLimit: parseInt(latestBlock?.gasLimit || '420000000', 16),
      difficulty,
      activeNodes,
      totalTransactions,
      lastBlocks: lastBlocks.slice(0, 25),
      blockTimes: blockTimes.map(t => parseFloat(t.toFixed(2))),
      txsPerBlock,
      gasPerBlock,
      epoch: {
        number: epochNumber,
        round,
        progress: epochProgressPercent,
        blocksRemaining,
        secondsToNextEpoch: Math.round(secondsToNextEpoch),
      },
      tps: parseFloat(tps.toFixed(2)),
      pendingTxs,
      timestamp: new Date().toISOString(),
    };

    // Update cache (per network)
    cacheByNetwork.set(network, { data: result, timestamp: Date.now() });

    return result;
}

/**
 * GET /api/v1/network/stats
 * Returns comprehensive network stats including blocks, gas, epoch, TPS
 */
export async function GET(request: NextRequest) {
  const network = resolveNetwork(new URL(request.url).searchParams.get('network'));
  const rpcUrl = getRpcUrl(network);

  // Check cache (per network)
  const cached = cacheByNetwork.get(network);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return NextResponse.json(cached.data, {
      headers: { 'Cache-Control': 'public, s-maxage=5' },
    });
  }

  // In-flight dedup (#281): if a fetch is already running for this network,
  // await it instead of firing another 25+ RPC calls in parallel.
  if (!inflight.has(network)) {
    const promise = fetchStats(network, rpcUrl).finally(() => inflight.delete(network));
    inflight.set(network, promise);
  }

  try {
    const result = await inflight.get(network)!;
    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'public, s-maxage=5' },
    });
  } catch (error: any) {
    console.error(`Error fetching network stats (${network}):`, error);

    // If we have stale cached data for this network, return it with a degraded
    // flag so the UI can surface a "stale / retrying" indicator instead of a blank screen.
    const stale = cacheByNetwork.get(network);
    if (stale) {
      return NextResponse.json(
        { ...stale.data, stale: true, staleReason: error.message },
        {
          status: 200,
          headers: { 'Cache-Control': 'no-store', 'X-Stats-Stale': '1' },
        }
      );
    }

    return NextResponse.json(
      {
        error: 'Failed to fetch network stats',
        message: error.message,
      },
      { status: 503 }
    );
  }
}
