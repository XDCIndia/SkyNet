/**
 * XDC SkyNet — Operator Reward Ledger (#477)
 *
 * Per-epoch reward attribution on top of the balance-sampling ledger
 * (skynet.masternode_rewards, migration 032):
 *
 *   - recordRewardSample runs continuously for every registered masternode
 *     coinbase (previously samples only accumulated when someone opened the
 *     economics page).
 *   - Each closed epoch gets: realized reward (sum of in-epoch balance
 *     deltas), sealed/missed slots (from node_epoch_duty via coinbase),
 *     expected reward (sealed × realized reward-per-block), and a shortfall
 *     flag when actual < SHORTFALL_RATIO × expected.
 *   - Shortfalls fire a 'reward_shortfall' alert — doubles as a node-health
 *     signal ("expected ~X, received 0").
 */

import { getSharedPool } from '@/lib/db/shared-pool';
import { queryAll } from '@/lib/db';
import { recordRewardSample } from '@/lib/masternode-rewards';
import { fetchMasternodeData } from '@/lib/masternode';
import { fireAlert } from '@/lib/alert-trigger-engine';

const pool = getSharedPool();

const SHORTFALL_RATIO = parseFloat(process.env.REWARD_SHORTFALL_RATIO || '0.5');
const PERF_WINDOW_DAYS = 30;

export interface EpochLedgerRow {
  epoch: number;
  samples: number;
  realizedRewardXdc: number | null;
  sealed: number | null;
  missed: number | null;
  expectedRewardXdc: number | null;
  shortfall: boolean;
}

/** Realized reward per sealed block over the trailing window (node's own ratio). */
async function rewardPerBlock(address: string): Promise<number | null> {
  const rows = await queryAll<{ reward_per_block: string | null }>(
    `SELECT
       CASE WHEN COALESCE(SUM(d.sealed), 0) > 0
            THEN SUM(r.reward_xdc) / SUM(d.sealed)
            ELSE NULL END AS reward_per_block
     FROM skynet.masternode_rewards r
     JOIN skynet.nodes n ON LOWER(n.coinbase) = LOWER($1)
     JOIN skynet.node_epoch_duty d
       ON d.node_id = n.id AND d.epoch = r.epoch
     WHERE LOWER(r.address) = LOWER($1)
       AND r.reward_xdc > 0
       AND r.sampled_at > NOW() - INTERVAL '${PERF_WINDOW_DAYS} days'`,
    [address]
  );
  const v = rows[0]?.reward_per_block;
  return v === null || v === undefined ? null : parseFloat(v);
}

/**
 * Per-epoch ledger for a validator: realized vs expected rewards with
 * shortfall flags.
 */
export async function getEpochRewardLedger(address: string, limit = 50): Promise<EpochLedgerRow[]> {
  const rpb = await rewardPerBlock(address);

  const rows = await queryAll<{
    epoch: number;
    samples: string;
    realized: string | null;
    sealed: string | null;
    missed: string | null;
  }>(
    `SELECT
       r.epoch,
       COUNT(*) AS samples,
       SUM(r.reward_xdc) FILTER (WHERE r.reward_xdc > 0) AS realized,
       MAX(d.sealed) AS sealed,
       MAX(d.missed) AS missed
     FROM skynet.masternode_rewards r
     LEFT JOIN skynet.nodes n ON LOWER(n.coinbase) = LOWER($1)
     LEFT JOIN skynet.node_epoch_duty d
       ON d.node_id = n.id AND d.epoch = r.epoch
     WHERE LOWER(r.address) = LOWER($1)
       AND r.epoch IS NOT NULL
     GROUP BY r.epoch
     ORDER BY r.epoch DESC
     LIMIT $2`,
    [address, limit]
  );

  return rows.map((r) => {
    const realized = r.realized === null ? null : parseFloat(r.realized);
    const sealed = r.sealed === null ? null : parseInt(r.sealed, 10);
    const expected = sealed !== null && rpb !== null ? sealed * rpb : null;
    return {
      epoch: r.epoch,
      samples: parseInt(r.samples, 10),
      realizedRewardXdc: realized,
      sealed,
      missed: r.missed === null ? null : parseInt(r.missed, 10),
      expectedRewardXdc: expected,
      shortfall:
        expected !== null && realized !== null && expected > 0
          ? realized < expected * SHORTFALL_RATIO
          : false,
    };
  });
}

// ─────────────────────────────────────────────────────────────
// Reward watcher job — continuous sampling + shortfall alerts
// ─────────────────────────────────────────────────────────────

export async function runRewardWatcher(network: string = 'mainnet'): Promise<void> {
  const client = await pool.connect();
  try {
    const data = await fetchMasternodeData(undefined, network);
    const candidateAddrs = new Set(
      [...data.masternodes, ...data.standbynodes].map((c) => c.address)
    );

    // Registered nodes whose coinbase is a governance candidate
    const nodes = await client.query(
      `SELECT id, name, LOWER(coinbase) AS coinbase
       FROM skynet.nodes
       WHERE coinbase IS NOT NULL AND coinbase != '' AND is_active = true`
    );

    for (const node of nodes.rows) {
      if (!candidateAddrs.has(node.coinbase)) continue;

      // 1. Continuous balance sampling (recordRewardSample is throttled)
      try {
        await recordRewardSample(node.coinbase, data.epoch, data.blockNumber, network);
      } catch (err: any) {
        console.error(`[RewardWatcher] sample failed for ${node.coinbase}:`, err.message);
      }

      // 2. Expected-vs-actual for the last closed epoch
      try {
        const ledger = await getEpochRewardLedger(node.coinbase, 2);
        const closed = ledger.find((r) => r.epoch === data.epoch - 1);
        if (!closed || closed.sealed === null || closed.sealed === 0) continue;
        if (closed.expectedRewardXdc === null || closed.expectedRewardXdc <= 0) continue;

        const actual = closed.realizedRewardXdc ?? 0;
        if (actual < closed.expectedRewardXdc * SHORTFALL_RATIO) {
          // Dedup per epoch: only fire if no alert exists for this epoch yet
          const existing = await client.query(
            `SELECT id FROM skynet.alerts
             WHERE rule_type = 'reward_shortfall' AND node_id = $1
               AND message LIKE $2
             LIMIT 1`,
            [node.id, `%epoch ${closed.epoch}%`]
          );
          if (existing.rows.length > 0) continue;

          await fireAlert(client, {
            ruleType: 'reward_shortfall',
            nodeId: node.id,
            nodeName: node.name,
            severity: 'warning',
            title: `Reward shortfall on ${node.name} (epoch ${closed.epoch})`,
            message: `Expected ~${closed.expectedRewardXdc.toFixed(4)} XDC for ${closed.sealed} sealed slots in epoch ${closed.epoch}, received ${actual.toFixed(4)} XDC` +
              (closed.missed ? ` (${closed.missed} slots missed)` : ''),
            extraKey: `reward-shortfall-${node.id}-${closed.epoch}`,
          });
        }
      } catch (err: any) {
        if (!err.message?.includes('does not exist')) {
          console.error(`[RewardWatcher] shortfall check failed for ${node.coinbase}:`, err.message);
        }
      }
    }
  } catch (err: any) {
    console.error('[RewardWatcher] run error:', err.message);
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────
// Scheduler
// ─────────────────────────────────────────────────────────────

let _watcherInterval: NodeJS.Timeout | null = null;

export function startRewardWatcher(intervalMs = 30 * 60_000): void {
  if (_watcherInterval) return;
  setTimeout(() => {
    runRewardWatcher().catch(err => console.error('[RewardWatcher] initial run error:', err));
  }, 2 * 60_000);
  _watcherInterval = setInterval(() => {
    runRewardWatcher().catch(err => console.error('[RewardWatcher] error:', err));
  }, intervalMs);
  console.log(`[RewardWatcher] started, interval=${intervalMs}ms, shortfall<${SHORTFALL_RATIO * 100}% of expected`);
}

export function stopRewardWatcher(): void {
  if (_watcherInterval) {
    clearInterval(_watcherInterval);
    _watcherInterval = null;
  }
}
