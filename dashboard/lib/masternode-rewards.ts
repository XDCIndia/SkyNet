/**
 * Masternode Rewards — on-chain economics for XDC validators.
 *
 * The XDC validator contract (0x…0088) tracks stake/voters but NOT rewards.
 * Masternode rewards are paid to the validator coinbase as block rewards, so
 * realized rewards are derived from periodic eth_getBalance samples stored in
 * skynet.masternode_rewards:
 *
 *   reward(sample n) = balance(n) - balance(n-1)
 *   reward/epoch     = trailing average of positive deltas per epoch
 *   APY estimate     = reward/epoch × EPOCHS_PER_YEAR / stake
 *   missed-block cost = missed blocks × realized reward per produced block
 *
 * Delegator ROI / commission are NOT derivable from the contract reads we
 * have, so they are returned as null rather than fabricated.
 */
import { queryOne, queryAll, query } from '@/lib/db';
import { fetchBalanceWei, fetchMasternodeData, type MasternodeInfo } from '@/lib/masternode';
import { toXdcAddress } from '@/lib/ui-utils';

export const EPOCHS_PER_YEAR = 17532; // 900-block epochs, ~2s blocks → 1800s/epoch
const TRAILING_DAYS = 30;
const SAMPLE_THROTTLE_MS = 30 * 60 * 1000; // record at most one sample per 30 min
const PERF_EPOCHS = 10;

export interface RewardSample {
  epoch: number | null;
  blockNumber: number | null;
  balanceXdc: number;
  rewardXdc: number | null;
  rewardPerBlock: number | null;
  sampledAt: string;
}

export interface ValidatorEconomics {
  address: string;
  xdcAddress: string;
  status: string;
  stake: string;
  stakeXdc: number;
  owner?: string;
  coinbaseBalanceXdc: number | null;
  trailing: {
    days: number;
    samples: number;
    realizedRewardsXdc: number;
    rewardsPerEpochXdc: number | null;
    rewardPerBlockXdc: number | null;
  };
  apy: {
    estimatedPct: number | null;
    basis: 'realized' | 'unavailable';
    note: string;
  };
  performance: {
    epochsAnalyzed: number;
    blocksProduced: number;
    blocksMissed: number;
    missedBlockCostXdc: number | null;
  };
  penalties: {
    events30d: number;
    currentlyPenalized: boolean;
  };
  delegator: {
    roiPct: null;
    commissionPct: null;
    note: string;
  };
  history: RewardSample[];
  forecast: {
    epochsAhead: number;
    projectedXdc: number | null;
  };
  dataAvailability: {
    balanceSampling: boolean;
    rewardHistory: boolean;
    performance: boolean;
  };
  generatedAt: string;
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export function normalizeAddress(input: string): string | null {
  const raw = (input || '').trim().toLowerCase();
  const hex = raw.startsWith('xdc') ? '0x' + raw.slice(3) : raw;
  return /^0x[0-9a-f]{40}$/.test(hex) ? hex : null;
}

/** Record a balance sample if the last one is older than the throttle window. */
export async function recordRewardSample(
  address: string,
  epoch: number | null,
  blockNumber: number | null,
  network?: string
): Promise<RewardSample | null> {
  const recent = await queryOne<{ sampled_at: string; balance_xdc: string }>(
    `SELECT sampled_at, balance_xdc FROM skynet.masternode_rewards
     WHERE LOWER(address) = $1
     ORDER BY sampled_at DESC
     LIMIT 1`,
    [address]
  );

  if (recent && Date.now() - new Date(recent.sampled_at).getTime() < SAMPLE_THROTTLE_MS) {
    return null; // throttled — existing sample is fresh enough
  }

  const balanceWei = await fetchBalanceWei(undefined, address, network);
  const balanceXdc = Number(balanceWei) / 1e18;

  const prevBalance = recent ? num(recent.balance_xdc) : null;
  const reward = prevBalance === null ? null : balanceXdc - prevBalance;

  await query(
    `INSERT INTO skynet.masternode_rewards
       (address, epoch, block_number, balance_xdc, reward_xdc)
     VALUES ($1, $2, $3, $4, $5)`,
    [address, epoch, blockNumber, balanceXdc, reward]
  );

  return {
    epoch,
    blockNumber,
    balanceXdc,
    rewardXdc: reward,
    rewardPerBlock: null,
    sampledAt: new Date().toISOString(),
  };
}

async function getTrailingRewards(address: string): Promise<{
  samples: number;
  realizedRewardsXdc: number;
  rewardsPerEpochXdc: number | null;
  rewardPerBlockXdc: number | null;
}> {
  const row = await queryOne<{
    samples: string;
    realized: string | null;
    per_epoch: string | null;
  }>(
    `SELECT
       COUNT(*) AS samples,
       COALESCE(SUM(reward_xdc) FILTER (WHERE reward_xdc > 0), 0) AS realized,
       AVG(reward_xdc) FILTER (WHERE reward_xdc > 0) AS per_epoch
     FROM skynet.masternode_rewards
     WHERE LOWER(address) = $1
       AND sampled_at > NOW() - INTERVAL '${TRAILING_DAYS} days'`,
    [address]
  );

  return {
    samples: num(row?.samples),
    realizedRewardsXdc: Math.round(num(row?.realized) * 1e6) / 1e6,
    rewardsPerEpochXdc: row?.per_epoch === null || row?.per_epoch === undefined
      ? null
      : Math.round(num(row.per_epoch) * 1e6) / 1e6,
    rewardPerBlockXdc: null, // computed later with performance data
  };
}

async function getPerformanceSummary(address: string): Promise<{
  epochsAnalyzed: number;
  blocksProduced: number;
  blocksMissed: number;
}> {
  const row = await queryOne<{
    epochs: string;
    produced: string;
    missed: string;
  }>(
    `SELECT COUNT(*) AS epochs,
            COALESCE(SUM(blocks_produced), 0) AS produced,
            COALESCE(SUM(missed_blocks), 0) AS missed
     FROM (
       SELECT blocks_produced, missed_blocks
       FROM skynet.validator_performance
       WHERE LOWER(address) = $1
       ORDER BY calculated_at DESC
       LIMIT $2
     ) recent`,
    [address, PERF_EPOCHS]
  );

  return {
    epochsAnalyzed: num(row?.epochs),
    blocksProduced: num(row?.produced),
    blocksMissed: num(row?.missed),
  };
}

async function getPenaltyEvents(address: string): Promise<number> {
  const row = await queryOne<{ events: string }>(
    `SELECT COUNT(*) AS events
     FROM skynet.masternode_snapshots
     WHERE LOWER(address) = $1
       AND status = 'penalized'
       AND collected_at > NOW() - INTERVAL '30 days'`,
    [address]
  );
  return num(row?.events);
}

async function getRewardHistory(address: string, limit = 50): Promise<RewardSample[]> {
  const rows = await queryAll<{
    epoch: number | null;
    block_number: string | null;
    balance_xdc: string;
    reward_xdc: string | null;
    sampled_at: string;
  }>(
    `SELECT epoch, block_number, balance_xdc, reward_xdc, sampled_at
     FROM skynet.masternode_rewards
     WHERE LOWER(address) = $1
     ORDER BY sampled_at DESC
     LIMIT $2`,
    [address, limit]
  );

  return rows.map((r) => ({
    epoch: r.epoch,
    blockNumber: r.block_number === null ? null : Number(r.block_number),
    balanceXdc: num(r.balance_xdc),
    rewardXdc: r.reward_xdc === null ? null : num(r.reward_xdc),
    rewardPerBlock: null,
    sampledAt: r.sampled_at,
  }));
}

function findValidator(data: Awaited<ReturnType<typeof fetchMasternodeData>>, address: string): MasternodeInfo | null {
  const all = [...data.masternodes, ...data.standbynodes, ...data.penalized];
  return all.find((m) => m.address.toLowerCase() === address) || null;
}

export async function getValidatorEconomics(
  addressInput: string,
  network = 'mainnet',
  forecastEpochs = 48
): Promise<ValidatorEconomics | null> {
  const address = normalizeAddress(addressInput);
  if (!address) return null;

  const data = await fetchMasternodeData(undefined, network);
  const info = findValidator(data, address);
  if (!info) return null;

  const stakeXdc = parseFloat((info.stake || '0').replace(/,/g, '')) || 0;

  // Live balance (also lazily records a sample when the window allows)
  let balanceXdc: number | null = null;
  try {
    const wei = await fetchBalanceWei(undefined, address, network);
    balanceXdc = Math.round((Number(wei) / 1e18) * 1e6) / 1e6;
    await recordRewardSample(address, data.epoch, data.blockNumber, network).catch(() => null);
  } catch {
    balanceXdc = null;
  }

  const [trailing, performance, penaltyEvents, history] = await Promise.all([
    getTrailingRewards(address),
    getPerformanceSummary(address),
    getPenaltyEvents(address),
    getRewardHistory(address),
  ]);

  // Realized reward per produced block (needs both reward + performance data)
  const rewardPerBlockXdc =
    trailing.rewardsPerEpochXdc !== null && performance.blocksProduced > 0
      ? Math.round((trailing.rewardsPerEpochXdc / (performance.blocksProduced / Math.max(1, performance.epochsAnalyzed))) * 1e8) / 1e8
      : null;

  const apyPct =
    trailing.rewardsPerEpochXdc !== null && stakeXdc > 0
      ? Math.round(((trailing.rewardsPerEpochXdc * EPOCHS_PER_YEAR) / stakeXdc) * 10000) / 100
      : null;

  const missedBlockCostXdc =
    rewardPerBlockXdc !== null && performance.blocksMissed > 0
      ? Math.round(performance.blocksMissed * rewardPerBlockXdc * 1e6) / 1e6
      : null;

  const projectedXdc =
    trailing.rewardsPerEpochXdc !== null
      ? Math.round(trailing.rewardsPerEpochXdc * forecastEpochs * 1e6) / 1e6
      : null;

  return {
    address,
    xdcAddress: toXdcAddress(address),
    status: info.status,
    stake: info.stake || '0',
    stakeXdc,
    owner: info.owner,
    coinbaseBalanceXdc: balanceXdc,
    trailing: {
      days: TRAILING_DAYS,
      samples: trailing.samples,
      realizedRewardsXdc: trailing.realizedRewardsXdc,
      rewardsPerEpochXdc: trailing.rewardsPerEpochXdc,
      rewardPerBlockXdc,
    },
    apy: {
      estimatedPct: apyPct,
      basis: apyPct !== null ? 'realized' : 'unavailable',
      note:
        apyPct !== null
          ? `Derived from realized on-chain rewards over the last ${TRAILING_DAYS} days (${trailing.samples} samples).`
          : 'APY becomes available after enough balance samples accumulate (rewards are sampled every 30 min).',
    },
    performance: {
      epochsAnalyzed: performance.epochsAnalyzed,
      blocksProduced: performance.blocksProduced,
      blocksMissed: performance.blocksMissed,
      missedBlockCostXdc,
    },
    penalties: {
      events30d: penaltyEvents,
      currentlyPenalized: info.status === 'penalized',
    },
    delegator: {
      roiPct: null,
      commissionPct: null,
      note: 'Delegator ROI and commission are not exposed by the XDC validator contract reads currently available.',
    },
    history,
    forecast: {
      epochsAhead: forecastEpochs,
      projectedXdc,
    },
    dataAvailability: {
      balanceSampling: balanceXdc !== null,
      rewardHistory: history.length > 1,
      performance: performance.epochsAnalyzed > 0,
    },
    generatedAt: new Date().toISOString(),
  };
}

export async function getRewardForecast(
  addressInput: string,
  epochsAhead = 48,
  network = 'mainnet'
): Promise<{
  address: string;
  epochsAhead: number;
  projectedXdc: number | null;
  rewardsPerEpochXdc: number | null;
  projectedApyPct: number | null;
  samplesUsed: number;
} | null> {
  const address = normalizeAddress(addressInput);
  if (!address) return null;

  const safeEpochs = Math.min(Math.max(Math.floor(epochsAhead) || 48, 1), 17532);
  const trailing = await getTrailingRewards(address);

  const data = await fetchMasternodeData(undefined, network);
  const info = findValidator(data, address);
  const stakeXdc = parseFloat((info?.stake || '0').replace(/,/g, '')) || 0;

  return {
    address,
    epochsAhead: safeEpochs,
    projectedXdc:
      trailing.rewardsPerEpochXdc !== null
        ? Math.round(trailing.rewardsPerEpochXdc * safeEpochs * 1e6) / 1e6
        : null,
    rewardsPerEpochXdc: trailing.rewardsPerEpochXdc,
    projectedApyPct:
      trailing.rewardsPerEpochXdc !== null && stakeXdc > 0
        ? Math.round(((trailing.rewardsPerEpochXdc * EPOCHS_PER_YEAR) / stakeXdc) * 10000) / 100
        : null,
    samplesUsed: trailing.samples,
  };
}

/** CSV export of reward samples for tax reporting. */
export async function getTaxReportRows(
  addressInput: string,
  year: number
): Promise<{ rows: string[][]; filename: string } | null> {
  const address = normalizeAddress(addressInput);
  if (!address) return null;

  const safeYear = Math.min(Math.max(Math.floor(year) || new Date().getFullYear(), 2019), 2100);

  const rows = await queryAll<{
    sampled_at: string;
    epoch: number | null;
    block_number: string | null;
    balance_xdc: string;
    reward_xdc: string | null;
  }>(
    `SELECT sampled_at, epoch, block_number, balance_xdc, reward_xdc
     FROM skynet.masternode_rewards
     WHERE LOWER(address) = $1
       AND sampled_at >= make_date($2, 1, 1)
       AND sampled_at < make_date($2 + 1, 1, 1)
     ORDER BY sampled_at ASC`,
    [address, safeYear]
  );

  const header = ['date', 'epoch', 'block_number', 'balance_xdc', 'reward_xdc'];
  const body = rows.map((r) => [
    new Date(r.sampled_at).toISOString(),
    r.epoch === null ? '' : String(r.epoch),
    r.block_number ?? '',
    num(r.balance_xdc).toFixed(6),
    r.reward_xdc === null ? '' : num(r.reward_xdc).toFixed(6),
  ]);

  return {
    rows: [header, ...body],
    filename: `xdc-validator-rewards-${address.slice(0, 10)}-${safeYear}.csv`,
  };
}
