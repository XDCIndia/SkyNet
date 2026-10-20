/**
 * Cached last-completed-epoch reward source shared by the masternode stats
 * route and the rewards calculator (#1147). Extracted verbatim from
 * app/api/v1/masternodes/stats/route.ts; adds avgRewardXdc to the result.
 */
import { getRpcUrl } from '@/lib/rpc';
import { REQUIRED_STAKE_XDC } from '@/lib/rewards-calculator';
import { checkpointBlockForEpoch, EPOCH_LENGTH } from '@/lib/reward-ledger';

// XDC masternode staking economics (Issue #106)
export { REQUIRED_STAKE_XDC };
const BLOCK_TIME_SECONDS = 2;
export const EPOCHS_PER_YEAR = (365.25 * 24 * 3600) / (EPOCH_LENGTH * BLOCK_TIME_SECONDS);

// Estimated APY moves slowly — cache per serverless instance.
let apyCache: { apy: number; epoch: number; avgRewardXdc: number; at: number } | null = null;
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
export async function fetchEstimatedApy(
  blockNumber: number
): Promise<{ apy: number; epoch: number; avgRewardXdc: number } | null> {
  if (apyCache && Date.now() - apyCache.at < APY_CACHE_TTL) {
    return { apy: apyCache.apy, epoch: apyCache.epoch, avgRewardXdc: apyCache.avgRewardXdc };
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

    apyCache = { apy, epoch, avgRewardXdc, at: Date.now() };
    return { apy, epoch, avgRewardXdc };
  } catch {
    return null;
  }
}

