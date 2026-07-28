import { NextRequest, NextResponse } from 'next/server';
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

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const limit = Math.min(parseInt(searchParams.get('limit') || '20'), 100);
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
    // block_height only increases over time, so the number of distinct
    // blocks observed in the window is (MAX - MIN + 1) — an aggregate that
    // needs a single pass with no sort/materialization, and is at least as
    // accurate as the old DISTINCT count (which already undercounted the
    // true block range because metrics are sampled, not collected every
    // block).
    const totalBlocksResult = await query(`
      SELECT COALESCE(MAX(block_height) - MIN(block_height) + 1, 0) as total
      FROM skynet.node_metrics
      WHERE block_height IS NOT NULL
        AND collected_at > NOW() - ($1 || ' hours')::interval
    `, [hours]);

    const totalGapBlocks = parseInt(countResult.rows[0]?.total || '0');
    const totalBlocks = parseInt(totalBlocksResult.rows[0]?.total || '1');
    const gapRate = totalBlocks > 0 ? (totalGapBlocks / totalBlocks) * 100 : 0;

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
      }))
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
