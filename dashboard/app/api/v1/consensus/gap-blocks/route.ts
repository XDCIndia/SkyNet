import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_CHAIN_ID } from '@/lib/chains';
import { query } from '@/lib/db';

export const dynamic = 'force-dynamic';

interface GapBlock {
  blockNumber: number;
  epochNumber: number;
  roundNumber: number | null;
  expectedProducer: string;
  expectedProducerXdc: string;
  actualProducer: string | null;
  actualProducerXdc: string | null;
  gapType: 'missed_turn' | 'late_block' | 'forked';
  timeToNextBlock: number | null;
  detectedAt: string;
}

interface GapBlockStats {
  totalGapBlocks: number;
  recentGapBlocks: GapBlock[];
  gapRate: number; // percentage of blocks that are gaps
  topOffenders: {
    address: string;
    xdcAddress: string;
    missedCount: number;
  }[];
  hourlyRate: {
    hour: string;
    count: number;
  }[];
  /**
   * #883: skynet.gap_blocks is a confirmed no-writer gap table
   * (__tests__/lib/table-writer-guard.test.ts) — a windowed COUNT(*) of 0 is
   * indistinguishable, by itself, from "genuinely zero gaps in this window".
   * `measured` follows the same all-time-existence check
   * (app/api/v1/consensus/health-score/route.ts's GAP_BLOCKS_EVER_RECORDED_QUERY,
   * services/consensus-war-room.ts's gapBlocksEverRecorded) so
   * totalGapBlocks/gapRate/topOffenders/hourlyRate read as "not measured"
   * rather than a fabricated "0 gaps, perfectly healthy" until a real writer
   * lands.
   */
  measured: boolean;
  unmeasuredReason?: string;
}

/**
 * GET /api/v1/consensus/gap-blocks
 * Returns gap block (missed turns) tracking data
 */
// #819: `hours` used to be parsed with no upper bound and interpolated raw
// into 5 SQL statements, so a caller could force a full-table scan (e.g.
// hours=87600 for "10 years"). Clamp it the same way the sibling `limit`
// param on the line below already is, and fall back to the default on
// anything non-numeric (including 0/negative) rather than propagating NaN
// or an out-of-range value into the query.
const HOURS_DEFAULT = 24;
const HOURS_MIN = 1;
const HOURS_MAX = 168; // 7 days

function clampHours(raw: string | null): number {
  const parsed = parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return HOURS_DEFAULT;
  return Math.min(Math.max(parsed, HOURS_MIN), HOURS_MAX);
}

// Post-merge fix: `limit` was `Math.min(parseInt(raw || '20'), 100)` with no
// lower bound and no NaN guard. parseInt('abc') -> NaN, and
// Math.min(NaN, 100) -> NaN, which gets interpolated as `LIMIT $1` with a
// NaN parameter -> Postgres throws and the route 500s. parseInt('-5') -> -5,
// which is a syntactically invalid LIMIT -> 500 as well. Clamp it the same
// way clampHours() above does: non-numeric falls back to the default,
// everything else is bounded to [LIMIT_MIN, LIMIT_MAX].
const LIMIT_DEFAULT = 20;
const LIMIT_MIN = 1;
const LIMIT_MAX = 100;

function clampLimit(raw: string | null): number {
  const parsed = parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return LIMIT_DEFAULT;
  return Math.min(Math.max(parsed, LIMIT_MIN), LIMIT_MAX);
}

// #819 (follow-up): the "gap rate" denominator needs to be the block count
// for ONE chain. node_metrics mixes mainnet (chain_id 50, ~65M height),
// apothem, and several private/devnet chains (chain_id in the low hundred
// thousands), plus rows where the agent couldn't read a height and coerced
// to block_height = 0 (see `blockHeight || 0` in both heartbeat routes).
// node_metrics.chain_id itself is effectively unpopulated in practice
// (verified against production: 1 non-null row out of ~4.9M), so chain
// scoping has to go through skynet.nodes, whose chain_id/network columns
// are reliably populated. gap_blocks (the numerator) has no chain column at
// all, but it is inherently mainnet data: masternodes/XDPoS sealing only
// exists on chain 50 in this fleet, matching the `network = 'mainnet'`
// default already used for consensus scoring elsewhere (services/
// validator-score.ts). So: bound the denominator to mainnet nodes only, and
// drop block_height = 0 sentinel rows, which would otherwise pin MIN at 0
// and inflate the range by orders of magnitude regardless of which
// aggregate expression is used.
// Sourced from the shared registry, not redeclared: #826 removed per-file chain
// constants precisely so there is one source of truth. gap_blocks itself has no
// chain column (verified against production), so consensus gap analysis is
// implicitly single-chain and uses the registry's default chain.
const MAINNET_CHAIN_ID = DEFAULT_CHAIN_ID;

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const limit = clampLimit(searchParams.get('limit'));
    const hours = clampHours(searchParams.get('hours'));

    // Get recent gap blocks
    const gapsResult = await query(`
      SELECT
        block_number,
        epoch_number,
        round_number,
        expected_producer,
        actual_producer,
        gap_type,
        time_to_next_block_ms,
        detected_at
      FROM skynet.gap_blocks
      WHERE detected_at > NOW() - ($2 || ' hours')::interval
      ORDER BY block_number DESC
      LIMIT $1
    `, [limit, hours]);

    // Get total gap block count
    const countResult = await query(`
      SELECT COUNT(*) as total
      FROM skynet.gap_blocks
      WHERE detected_at > NOW() - ($1 || ' hours')::interval
    `, [hours]);

    // Get top offenders
    const offendersResult = await query(`
      SELECT
        expected_producer,
        COUNT(*) as missed_count
      FROM skynet.gap_blocks
      WHERE detected_at > NOW() - ($1 || ' hours')::interval
      GROUP BY expected_producer
      ORDER BY missed_count DESC
      LIMIT 10
    `, [hours]);

    // Get hourly rate
    const hourlyResult = await query(`
      SELECT
        DATE_TRUNC('hour', detected_at) as hour,
        COUNT(*) as count
      FROM skynet.gap_blocks
      WHERE detected_at > NOW() - ($1 || ' hours')::interval
      GROUP BY DATE_TRUNC('hour', detected_at)
      ORDER BY hour DESC
      LIMIT 24
    `, [hours]);

    // Calculate gap rate based on expected blocks.
    // #819: COUNT(DISTINCT block_height) forced Postgres to materialize and
    // sort every matching row (external merge sort, 33-44MB spilled to disk
    // at the default 24h window — same O(n log n) sort shape as #803).
    // MAX - MIN + 1 avoids the sort, but only means "blocks observed" if the
    // rows going into it are a single monotonically-increasing chain's
    // heights. Mixing every chain_id together (mainnet ~65M, apothem,
    // several private chains at ~100k-300k) plus block_height = 0 sentinel
    // rows made the range meaningless — see MAINNET_CHAIN_ID comment above.
    // Scoping to mainnet nodes only and dropping the 0-sentinel keeps the
    // single-pass Hash Join / Index Scan plan (no sort — verified via
    // EXPLAIN (ANALYZE, BUFFERS) against production) while making the
    // aggregate answer the right question: mainnet block range in the
    // window.
    const totalBlocksResult = await query(`
      SELECT COALESCE(MAX(block_height) - MIN(block_height) + 1, 0) as total
      FROM skynet.node_metrics
      WHERE block_height > 0
        AND collected_at > NOW() - ($1 || ' hours')::interval
        AND node_id IN (
          SELECT id FROM skynet.nodes WHERE chain_id = $2
        )
    `, [hours, MAINNET_CHAIN_ID]);

    const totalGapBlocks = parseInt(countResult.rows[0]?.total || '0');
    const totalBlocks = parseInt(totalBlocksResult.rows[0]?.total || '1');
    const gapRate = totalBlocks > 0 ? (totalGapBlocks / totalBlocks) * 100 : 0;

    // #883: all-time existence check (no window), same convention as
    // app/api/v1/consensus/health-score/route.ts's
    // GAP_BLOCKS_EVER_RECORDED_QUERY and services/consensus-war-room.ts's
    // gapBlocksEverRecorded — a windowed COUNT(*) of 0 above cannot by
    // itself distinguish "no writer has ever populated this table" from
    // "genuinely zero gaps in the requested window". Queried last (after the
    // five original queries) so this addition does not shift the positional
    // mock indices __tests__/api/v1/consensus/gap-blocks.test.ts already
    // pins for countResult/totalBlocksResult.
    const everRecordedResult = await query(
      `SELECT EXISTS (SELECT 1 FROM skynet.gap_blocks) as has_ever_recorded`
    );
    const gapBlocksHasWriter = everRecordedResult.rows[0]?.has_ever_recorded === true;

    // Format gap blocks
    const recentGapBlocks: GapBlock[] = gapsResult.rows.map(row => {
      const toXdc = (addr: string | null) => {
        if (!addr) return null;
        return addr.startsWith('0x') ? addr.replace('0x', 'xdc') : addr;
      };

      return {
        blockNumber: parseInt(row.block_number),
        epochNumber: row.epoch_number,
        roundNumber: row.round_number,
        expectedProducer: row.expected_producer,
        expectedProducerXdc: toXdc(row.expected_producer) || '',
        actualProducer: row.actual_producer,
        actualProducerXdc: toXdc(row.actual_producer),
        gapType: row.gap_type,
        timeToNextBlock: row.time_to_next_block_ms,
        detectedAt: row.detected_at
      };
    });

    // Fallback to node_metrics gap detection if no gap_blocks table data
    if (recentGapBlocks.length === 0) {
      const fallbackResult = await query(`
        SELECT
          block_height,
          consensus_epoch,
          consensus_round,
          block_producer,
          expected_block_producer,
          gap_block_detected,
          collected_at
        FROM skynet.node_metrics
        WHERE gap_block_detected = true
          AND collected_at > NOW() - ($2 || ' hours')::interval
        ORDER BY collected_at DESC
        LIMIT $1
      `, [limit, hours]);

      fallbackResult.rows.forEach(row => {
        const toXdc = (addr: string | null) => {
          if (!addr) return null;
          return addr.startsWith('0x') ? addr.replace('0x', 'xdc') : addr;
        };

        recentGapBlocks.push({
          blockNumber: parseInt(row.block_height),
          epochNumber: row.consensus_epoch,
          roundNumber: row.consensus_round,
          expectedProducer: row.expected_block_producer || 'unknown',
          expectedProducerXdc: toXdc(row.expected_block_producer) || 'unknown',
          actualProducer: row.block_producer,
          actualProducerXdc: toXdc(row.block_producer),
          gapType: 'missed_turn',
          timeToNextBlock: null,
          detectedAt: row.collected_at
        });
      });
    }

    const stats: GapBlockStats = {
      totalGapBlocks,
      recentGapBlocks,
      gapRate: parseFloat(gapRate.toFixed(2)),
      topOffenders: offendersResult.rows.map(row => ({
        address: row.expected_producer,
        xdcAddress: row.expected_producer.startsWith('0x')
          ? row.expected_producer.replace('0x', 'xdc')
          : row.expected_producer,
        missedCount: parseInt(row.missed_count)
      })),
      hourlyRate: hourlyResult.rows.map(row => ({
        hour: row.hour,
        count: parseInt(row.count)
      })),
      measured: gapBlocksHasWriter,
      ...(gapBlocksHasWriter
        ? {}
        : { unmeasuredReason: 'no writer for skynet.gap_blocks (table has never been populated)' }),
    };

    return NextResponse.json({
      success: true,
      data: stats,
      timestamp: new Date().toISOString()
    }, {
      headers: {
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30'
      }
    });
  } catch (error: any) {
    console.error('Gap blocks error:', error.message);
    return NextResponse.json({
      success: false,
      error: error.message
    }, { status: 500 });
  }
}
