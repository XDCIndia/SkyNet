import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { memGet, memSet } from '@/lib/cache';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  EPOCH_LENGTH,
  DEFAULT_BLOCK_TIME_SECONDS,
  recentEpochBoundaries,
  diffValidatorSets,
  computeAdoption,
  computeCountdown,
  parseClientVersion,
  type ValidatorSetDiff,
} from '@/lib/upgrades';

export const dynamic = 'force-dynamic';

/** Per-epoch cache: boundary/validator-set data is immutable once an epoch closes. */
const CACHE_TTL_SECONDS = 120;
const RECENT_EPOCHS = 6;

interface BlockSample {
  block_height: string | number;
  collected_at: string;
}

/** Latest block height + avg block time from recent node_metrics samples. */
async function getChainHead(): Promise<{ currentBlock: number; avgBlockTime: number } | null> {
  const result = await query(
    `SELECT block_height, collected_at
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL
     ORDER BY collected_at DESC
     LIMIT 10`
  );
  const rows: BlockSample[] = result.rows;
  if (rows.length === 0) return null;

  const currentBlock = Math.max(...rows.map((r) => parseInt(String(r.block_height), 10)));

  let totalBlockTime = 0;
  let samples = 0;
  for (let i = 0; i < rows.length - 1; i++) {
    const curr = rows[i];
    const prev = rows[i + 1];
    if (!curr || !prev) continue;
    const diffBlocks = parseInt(String(curr.block_height), 10) - parseInt(String(prev.block_height), 10);
    const diffMs = new Date(curr.collected_at).getTime() - new Date(prev.collected_at).getTime();
    if (diffBlocks > 0 && diffMs > 0) {
      totalBlockTime += diffMs / diffBlocks / 1000;
      samples++;
    }
  }
  const avgBlockTime = samples > 0 ? totalBlockTime / samples : DEFAULT_BLOCK_TIME_SECONDS;
  return { currentBlock, avgBlockTime };
}

/** Validator sets (masternode snapshots) grouped by epoch, oldest → newest. */
async function getValidatorSetChanges(currentEpoch: number): Promise<ValidatorSetDiff[]> {
  try {
    const result = await query(
      `SELECT DISTINCT ON (epoch, address) epoch, address
       FROM skynet.masternode_snapshots
       WHERE epoch >= $1 AND address IS NOT NULL
       ORDER BY epoch, address, collected_at DESC`,
      [currentEpoch - RECENT_EPOCHS]
    );
    const byEpoch = new Map<number, string[]>();
    for (const row of result.rows) {
      const e = Number(row.epoch);
      if (!byEpoch.has(e)) byEpoch.set(e, []);
      byEpoch.get(e)!.push(String(row.address));
    }
    const epochs = [...byEpoch.keys()].sort((a, b) => a - b);
    const diffs: ValidatorSetDiff[] = [];
    for (let i = 1; i < epochs.length; i++) {
      const prevEpoch = epochs[i - 1];
      const currEpoch = epochs[i];
      const prevSet = prevEpoch !== undefined ? byEpoch.get(prevEpoch) : undefined;
      const currSet = currEpoch !== undefined ? byEpoch.get(currEpoch) : undefined;
      if (currEpoch === undefined || !prevSet || !currSet) continue;
      diffs.push(diffValidatorSets(currEpoch, prevSet, currSet));
    }
    return diffs.reverse(); // newest first
  } catch {
    // masternode_snapshots empty/unavailable — degrade to no history
    return [];
  }
}

async function getProtocolUpgrades(): Promise<{ rows: any[]; available: boolean }> {
  try {
    const result = await query(
      `SELECT id, name, network, target_block, target_time, min_client_versions, status, notes
       FROM skynet.protocol_upgrades
       WHERE status != 'cancelled'
       ORDER BY target_block ASC NULLS LAST, id DESC
       LIMIT 20`
    );
    return { rows: result.rows, available: true };
  } catch (error: any) {
    // 42P01 = table missing (migration 111 not applied yet) — degrade to empty
    if (error?.code !== '42P01') {
      console.error('protocol_upgrades query failed:', error?.message);
    }
    return { rows: [], available: false };
  }
}

interface NodeVersionRow {
  node_id: string;
  client_version: string | null;
  protocol_version: string | null;
}

async function getLatestNodeVersions(): Promise<NodeVersionRow[]> {
  // The `collected_at` bound is what keeps this query finishing at all. Without
  // it the DISTINCT ON scans and sorts all of skynet.node_metrics — 34.4M rows,
  // growing ~6.5M/day — and the existing NULL predicate does not help, because
  // client_version is populated on nearly every row. This endpoint returned
  // HTTP 500 at exactly DB_STATEMENT_TIMEOUT (30s) on every request.
  //
  // 15 minutes rather than the 5 used by the fleet routes: this reports which
  // client version each node runs, and version identity is stable across a
  // restart gap in a way that block height and peer count are not, so a
  // slightly wider window costs nothing and tolerates a node that missed a
  // heartbeat cycle. A node silent longer than that is simply absent here,
  // which is honest — better than reporting a version it may no longer run.
  const result = await query(
    `SELECT DISTINCT ON (node_id) node_id, client_version, protocol_version
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - INTERVAL '15 minutes'
       AND (client_version IS NOT NULL OR protocol_version IS NOT NULL)
     ORDER BY node_id, collected_at DESC`
  );
  return result.rows;
}

/**
 * Derive lifecycle status from chain progress (read-time only, no writes):
 * within one epoch of target → active; at/past target → completed.
 */
function deriveStatus(stored: string, targetBlock: number | null, currentBlock: number): string {
  if (stored !== 'scheduled' && stored !== 'active') return stored;
  if (targetBlock === null) return stored;
  if (currentBlock >= targetBlock) return 'completed';
  if (currentBlock >= targetBlock - EPOCH_LENGTH) return 'active';
  return 'scheduled';
}

/**
 * GET /api/v1/network/upgrades
 * Protocol-upgrade event dashboard data (issue #502):
 * recent epoch boundary blocks, validator-set changes between epochs,
 * upgrade descriptors with countdown + version adoption, and the
 * queryable protocol/client config distribution of the fleet.
 * Responses are cached per epoch.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const head = await getChainHead();
    if (!head) {
      return NextResponse.json({
        success: true,
        data: {
          available: false,
          reason: 'no chain data',
          epochBoundaries: [],
          validatorSetChanges: [],
          upgrades: [],
          config: { clientVersions: [], protocolVersions: [] },
        },
        timestamp: new Date().toISOString(),
      });
    }

    const { currentBlock, avgBlockTime } = head;
    const currentEpoch = Math.floor(currentBlock / EPOCH_LENGTH);

    const cacheKey = `skynet:network-upgrades:${currentEpoch}`;
    const cached = memGet<object>(cacheKey);
    if (cached) {
      return NextResponse.json(cached, {
        headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' },
      });
    }

    const [validatorSetChanges, upgradesResult, nodeVersions] = await Promise.all([
      getValidatorSetChanges(currentEpoch),
      getProtocolUpgrades(),
      getLatestNodeVersions(),
    ]);

    // Upgrade-related config detection: what the fleet actually reports.
    const clientCounts = new Map<string, number>();
    const protocolCounts = new Map<string, number>();
    for (const row of nodeVersions) {
      const parsed = parseClientVersion(row.client_version);
      const clientKey = parsed ? `${parsed.client || 'unknown'}/${parsed.version}` : 'unparseable';
      clientCounts.set(clientKey, (clientCounts.get(clientKey) ?? 0) + 1);
      if (row.protocol_version) {
        const pv = String(row.protocol_version).slice(0, 20);
        protocolCounts.set(pv, (protocolCounts.get(pv) ?? 0) + 1);
      }
    }
    const sortDesc = (a: { count: number }, b: { count: number }) => b.count - a.count;
    const config = {
      clientVersions: [...clientCounts.entries()]
        .map(([client, count]) => ({ client, count }))
        .sort(sortDesc)
        .slice(0, 10),
      protocolVersions: [...protocolCounts.entries()]
        .map(([version, count]) => ({ version, count }))
        .sort(sortDesc)
        .slice(0, 10),
    };

    const upgrades = upgradesResult.rows.map((row) => {
      const targetBlock = row.target_block !== null ? Number(row.target_block) : null;
      const minClientVersions =
        row.min_client_versions && typeof row.min_client_versions === 'object'
          ? (row.min_client_versions as Record<string, string>)
          : {};
      const adoption = computeAdoption(nodeVersions, minClientVersions);
      return {
        id: row.id,
        name: String(row.name).slice(0, 200),
        network: row.network,
        status: deriveStatus(String(row.status), targetBlock, currentBlock),
        storedStatus: row.status,
        targetBlock,
        targetTime: row.target_time,
        notes: row.notes ? String(row.notes).slice(0, 500) : null,
        countdown: targetBlock !== null
          ? computeCountdown(targetBlock, currentBlock, avgBlockTime)
          : null,
        adoption,
      };
    });

    const body = {
      success: true,
      data: {
        available: true,
        upgradesTableAvailable: upgradesResult.available,
        epoch: {
          current: currentEpoch,
          length: EPOCH_LENGTH,
          currentBlock,
          avgBlockTime: Math.round(avgBlockTime * 1000) / 1000,
        },
        epochBoundaries: recentEpochBoundaries(currentBlock, RECENT_EPOCHS),
        validatorSetChanges,
        upgrades,
        config,
      },
      timestamp: new Date().toISOString(),
    };

    memSet(cacheKey, body, CACHE_TTL_SECONDS);

    return NextResponse.json(body, {
      headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' },
    });
  } catch (error: any) {
    console.error('Network upgrades error:', error?.message);
    return NextResponse.json(
      { success: false, error: 'Failed to load upgrade events' },
      { status: 500 }
    );
  }
}
