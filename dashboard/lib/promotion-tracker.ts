/**
 * XDC SkyNet — Standby → Masternode Promotion Tracker (#472)
 *
 * Once per epoch, reads the XDC governance contract (via fetchMasternodeData,
 * chain-reads only — no agent dependency), ranks every candidate by staked
 * votes, computes the top-108 cutoff, and snapshots the table.
 *
 * Alerts (to operators whose registered node coinbase matches a candidate):
 *   - entered top-108
 *   - dropped to standby
 *   - within NEAR_CUTOFF_PCT of the cutoff while on standby
 *   - outranked by competitors while near the cutoff
 *
 * Dedup: transitions are computed from the previous epoch's snapshot, so each
 * event fires at most once per epoch.
 */

import { getSharedPool } from '@/lib/db/shared-pool';
import { fetchMasternodeData, type MasternodeInfo } from './masternode';
import { fireAlert } from './alert-trigger-engine';

const pool = getSharedPool();

const MASTERNODE_SET_SIZE = 108;
const NEAR_CUTOFF_PCT = parseFloat(process.env.PROMOTION_NEAR_CUTOFF_PCT || '0.05'); // 5%
const OUTRANK_DROP_MIN = parseInt(process.env.PROMOTION_OUTRANK_DROP_MIN || '3', 10);
const OUTRANK_ZONE = 10; // only alert on rank drops within cutoff ±10

function stakeToNumber(stake?: string): number {
  return parseFloat((stake || '0').replace(/,/g, '')) || 0;
}

export async function runPromotionTracker(network: string = 'mainnet'): Promise<void> {
  const client = await pool.connect();
  try {
    const data = await fetchMasternodeData(undefined, network);

    // Skip if we already snapshotted this epoch
    const existing = await client.query(
      `SELECT 1 FROM skynet.candidate_snapshots WHERE network = $1 AND epoch = $2 LIMIT 1`,
      [network, data.epoch]
    );
    if (existing.rows.length > 0) return;

    // Rank all candidates by staked votes (desc)
    const all: MasternodeInfo[] = [
      ...data.masternodes,
      ...data.standbynodes,
      ...data.penalized,
    ];
    const ranked = all
      .map((c) => ({ ...c, votes: stakeToNumber(c.stake) }))
      .sort((a, b) => b.votes - a.votes);

    const cutoff = ranked.length >= MASTERNODE_SET_SIZE
      ? ranked[MASTERNODE_SET_SIZE - 1]!.votes
      : null;

    // Previous epoch snapshot for transition detection
    const prevRows = await client.query(
      `SELECT address, rank, is_in_top108, votes_xdc
       FROM skynet.candidate_snapshots
       WHERE network = $1 AND epoch = $2`,
      [network, data.epoch - 1]
    );
    const prevByAddr = new Map<string, { rank: number; is_in_top108: boolean; votes_xdc: number }>(
      prevRows.rows.map((r: any) => [r.address, {
        rank: r.rank,
        is_in_top108: r.is_in_top108,
        votes_xdc: parseFloat(r.votes_xdc),
      }])
    );

    // Insert snapshot rows
    const insertValues: unknown[] = [];
    const placeholders: string[] = [];
    ranked.forEach((c, i) => {
      const base = i * 9;
      placeholders.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9})`);
      insertValues.push(
        network, data.epoch, c.address, c.owner ?? null,
        c.votes, i + 1, c.status === 'active', c.status, cutoff
      );
    });

    // Chunk inserts to stay under parameter limits
    const CHUNK = 200;
    for (let i = 0; i < placeholders.length; i += CHUNK) {
      await client.query(
        `INSERT INTO skynet.candidate_snapshots
           (network, epoch, address, owner, votes_xdc, rank, is_in_top108, status, cutoff_votes_xdc)
         VALUES ${placeholders.slice(i, i + CHUNK).join(', ')}
         ON CONFLICT (network, epoch, address) DO NOTHING`,
        insertValues.slice(i * 9, (i + CHUNK) * 9)
      );
    }

    console.log(`[PromotionTracker] epoch ${data.epoch}: ${ranked.length} candidates, cutoff=${cutoff ?? 'n/a'} XDC`);

    // ── Alerts for operator-registered nodes (match by coinbase) ──
    if (prevByAddr.size > 0) {
      await fireTransitionAlerts(client, network, ranked, cutoff, prevByAddr);
    }
  } catch (err: any) {
    if (!err.message?.includes('does not exist')) {
      console.error('[PromotionTracker] run error:', err.message);
    }
  } finally {
    client.release();
  }
}

async function fireTransitionAlerts(
  client: any,
  network: string,
  ranked: (MasternodeInfo & { votes: number })[],
  cutoff: number | null,
  prevByAddr: Map<string, { rank: number; is_in_top108: boolean; votes_xdc: number }>
): Promise<void> {
  // Map operator coinbases → node ids
  const nodeRows = await client.query(
    `SELECT id, name, LOWER(coinbase) AS coinbase
     FROM skynet.nodes
     WHERE coinbase IS NOT NULL AND coinbase != '' AND is_active = true`
  );
  const nodeByCoinbase = new Map<string, { id: string; name: string }>(
    nodeRows.rows.map((r: any) => [r.coinbase, { id: r.id, name: r.name }])
  );

  for (let i = 0; i < ranked.length; i++) {
    const c = ranked[i]!;
    const node = nodeByCoinbase.get(c.address);
    if (!node) continue;

    const rank = i + 1;
    const inTop108 = c.status === 'active';
    const prev = prevByAddr.get(c.address);
    if (!prev) continue; // first sighting — no transition

    const base = {
      nodeId: node.id,
      nodeName: node.name,
    };

    // Entered top-108
    if (!prev.is_in_top108 && inTop108) {
      await fireAlert(client, {
        ...base,
        ruleType: 'promotion_entered',
        severity: 'info',
        title: `${node.name} promoted to masternode`,
        message: `Entered the top-${MASTERNODE_SET_SIZE} set (rank ${rank}, ${c.votes.toLocaleString()} XDC)`,
        extraKey: `promotion-entered-${c.address}`,
      });
    }

    // Dropped to standby
    if (prev.is_in_top108 && !inTop108 && c.status === 'standby') {
      await fireAlert(client, {
        ...base,
        ruleType: 'promotion_dropped',
        severity: 'critical',
        title: `${node.name} dropped to standby`,
        message: `Left the top-${MASTERNODE_SET_SIZE} set — now rank ${rank} with ${c.votes.toLocaleString()} XDC` +
          (cutoff ? ` (~${Math.max(0, cutoff - c.votes).toLocaleString()} XDC short of the cutoff)` : ''),
        extraKey: `promotion-dropped-${c.address}`,
      });
    }

    // Near cutoff while on standby
    if (!inTop108 && cutoff && c.votes >= cutoff * (1 - NEAR_CUTOFF_PCT) && c.votes < cutoff) {
      await fireAlert(client, {
        ...base,
        ruleType: 'promotion_near_cutoff',
        severity: 'warning',
        title: `${node.name} within ${NEAR_CUTOFF_PCT * 100}% of masternode cutoff`,
        message: `Rank ${rank}, ${c.votes.toLocaleString()} XDC — needs ~${(cutoff - c.votes).toLocaleString()} more XDC to enter the top-${MASTERNODE_SET_SIZE}`,
        extraKey: `promotion-near-${c.address}`,
      });
    }

    // Outranked: rank worsened while near the cutoff zone
    const rankDrop = rank - prev.rank;
    if (rankDrop >= OUTRANK_DROP_MIN && Math.abs(rank - MASTERNODE_SET_SIZE) <= OUTRANK_ZONE) {
      await fireAlert(client, {
        ...base,
        ruleType: 'promotion_outranked',
        severity: 'warning',
        title: `${node.name} outranked by competitors`,
        message: `Rank slipped ${prev.rank} → ${rank} near the top-${MASTERNODE_SET_SIZE} cutoff`,
        extraKey: `promotion-outranked-${c.address}`,
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Scheduler
// ─────────────────────────────────────────────────────────────

let _trackerInterval: NodeJS.Timeout | null = null;

export function startPromotionTracker(intervalMs = 10 * 60_000): void {
  if (_trackerInterval) return;
  setTimeout(() => {
    runPromotionTracker().catch(err => console.error('[PromotionTracker] initial run error:', err));
  }, 60_000);
  _trackerInterval = setInterval(() => {
    runPromotionTracker().catch(err => console.error('[PromotionTracker] error:', err));
  }, intervalMs);
  console.log(`[PromotionTracker] started, interval=${intervalMs}ms`);
}

export function stopPromotionTracker(): void {
  if (_trackerInterval) {
    clearInterval(_trackerInterval);
    _trackerInterval = null;
  }
}
