import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
import { fetchMasternodeData } from '@/lib/masternode';
import { getRpcUrl } from '@/lib/rpc';
import { checkpointBlockForEpoch, EPOCH_LENGTH } from '@/lib/reward-ledger';

// XDC masternode staking economics (Issue #106)
const REQUIRED_STAKE_XDC = 10_000_000;
const BLOCK_TIME_SECONDS = 2;
const EPOCHS_PER_YEAR = (365.25 * 24 * 3600) / (EPOCH_LENGTH * BLOCK_TIME_SECONDS);

// Estimated APY moves slowly — cache per serverless instance.
let apyCache: { apy: number; epoch: number; at: number } | null = null;
const APY_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<any> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`RPC error: ${response.status}`);
  const data = await response.json();
  if (data.error) throw new Error(`RPC error: ${data.error.message}`);
  return data.result;
}

/**
 * Estimate masternode APY from the last completed epoch's on-chain rewards
 * (XDPoS_getRewardByHash at the epoch checkpoint): average reward per
 * masternode, annualized against the 10M XDC required stake.
 * Returns null when the RPC is unavailable — never throws.
 */
async function fetchEstimatedApy(blockNumber: number): Promise<{ apy: number; epoch: number } | null> {
  if (apyCache && Date.now() - apyCache.at < APY_CACHE_TTL) {
    return { apy: apyCache.apy, epoch: apyCache.epoch };
  }
  try {
    const rpcUrl = getRpcUrl(undefined);
    // Last completed epoch — the current epoch's checkpoint may not be final.
    const epoch = Math.floor(blockNumber / EPOCH_LENGTH) - 1;
    if (epoch < 0) return null;

    const checkpoint = checkpointBlockForEpoch(epoch);
    const block = await rpcCall(rpcUrl, 'eth_getBlockByNumber', [`0x${checkpoint.toString(16)}`, false]);
    if (!block?.hash) return null;

    const result = await rpcCall(rpcUrl, 'XDPoS_getRewardByHash', [block.hash]);
    const rewards =
      result != null && typeof result === 'object'
        ? ((result.rewards ?? result) as Record<string, unknown>)
        : null;
    if (!rewards || typeof rewards !== 'object') return null;

    let totalWei = 0n;
    let count = 0;
    for (const value of Object.values(rewards)) {
      const raw = value != null && typeof value === 'object'
        ? (value as Record<string, unknown>).reward
        : value;
      try {
        if (typeof raw === 'string') {
          totalWei += BigInt(raw);
          count++;
        } else if (typeof raw === 'number' && Number.isFinite(raw)) {
          totalWei += BigInt(Math.trunc(raw));
          count++;
        }
      } catch {
        // skip malformed entry
      }
    }
    if (count === 0) return null;

    const avgRewardXdc = Number(totalWei / BigInt(count)) / 1e18;
    const apy = (avgRewardXdc * EPOCHS_PER_YEAR * 100) / REQUIRED_STAKE_XDC;
    if (!Number.isFinite(apy) || apy <= 0) return null;

    apyCache = { apy, epoch, at: Date.now() };
    return { apy, epoch };
  } catch {
    return null;
  }
}

/**
 * GET /api/v1/masternodes/stats
 * Returns aggregate masternode statistics
 */
export async function GET(request: NextRequest) {
  try {
    const data = await fetchMasternodeData();

    // Staking info (Issue #106) — best-effort APY estimate from chain rewards
    const staking = await fetchEstimatedApy(data.blockNumber);
    
    // Calculate stats
    const totalActive = data.masternodes.length;
    const totalStandby = data.standbynodes.length;
    const totalPenalized = data.penalized.length;
    
    // Calculate average stake
    const allNodes = [...data.masternodes, ...data.standbynodes];
    const totalStakeXDC = Number(data.totalStaked) / 1e18;
    const avgStake = totalActive > 0 ? totalStakeXDC / totalActive : 0;
    
    // Get top 10 by stake
    const topValidators = [...data.masternodes]
      .filter(m => m.stake)
      .sort((a, b) => {
        const aStake = parseFloat(a.stake?.replace(/,/g, '') || '0');
        const bStake = parseFloat(b.stake?.replace(/,/g, '') || '0');
        return bStake - aStake;
      })
      .slice(0, 10)
      .map(m => ({
        address: m.xdcAddress,
        stake: m.stake,
        percentage: totalStakeXDC > 0 
          ? ((parseFloat(m.stake?.replace(/,/g, '') || '0') / totalStakeXDC) * 100).toFixed(2)
          : '0',
      }));
    
    return NextResponse.json({
      success: true,
      data: {
        epoch: data.epoch,
        round: data.round,
        blockNumber: data.blockNumber,
        totalActive,
        totalStandby,
        totalPenalized,
        totalStaked: totalStakeXDC.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        totalStakedRaw: data.totalStaked.toString(),
        averageStake: avgStake.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        nakamotoCoefficient: data.nakamotoCoefficient,
        topValidators,
        staking: {
          requiredStakeXdc: REQUIRED_STAKE_XDC,
          estimatedApy: staking ? Number(staking.apy.toFixed(2)) : null,
          apyEpoch: staking?.epoch ?? null,
        },
      },
      timestamp: new Date().toISOString(),
    }, {
      headers: {
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=60',
      },
    });
  } catch (error: any) {
    console.error('Error fetching masternode stats:', error);
    
    return NextResponse.json(
      { 
        success: false,
        error: 'Failed to fetch masternode stats',
        message: error.message,
      },
      { status: 500 }
    );
  }
}
