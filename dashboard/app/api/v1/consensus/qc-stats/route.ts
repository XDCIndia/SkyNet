import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';

export const dynamic = 'force-dynamic';

interface QCStats {
  latestBlock: number;
  latestQCValid: boolean;
  signatureCount: number;
  thresholdRequired: number;
  thresholdPercent: number;
  timeToQC: number; // milliseconds
  averageTimeToQC: number;
  qcRate: number; // percentage of valid QCs
  recentQCs: {
    blockNumber: number;
    valid: boolean;
    signatures: number;
    timeToQC: number;
  }[];
  /**
   * #883: skynet.qc_metrics is a confirmed no-writer gap table
   * (__tests__/lib/table-writer-guard.test.ts) and node_metrics.qc_valid is
   * NULL in every row when it too has no writer. `false` here — never a
   * fabricated `latestQCValid: false`/`qcRate: 0` read as "QC actively
   * failing" — means neither data source has ever produced a row, the same
   * unmeasured reasoning app/api/v1/consensus/health-score/route.ts and
   * services/consensus-war-room.ts already apply to their qcValidity
   * component.
   */
  measured: boolean;
  unmeasuredReason?: string;
}

/**
 * GET /api/v1/consensus/qc-stats
 * Returns Quorum Certificate statistics
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const limit = Math.min(parseInt(searchParams.get('limit') || '20'), 100);

    // Get latest QC metrics
    const latestResult = await query(`
      SELECT 
        block_number,
        qc_valid,
        signature_count,
        threshold_required,
        time_to_qc_ms,
        collected_at
      FROM skynet.qc_metrics
      ORDER BY block_number DESC
      LIMIT 1
    `);

    // Get recent QC metrics for statistics
    const recentResult = await query(`
      SELECT 
        block_number,
        qc_valid,
        signature_count,
        threshold_required,
        time_to_qc_ms
      FROM skynet.qc_metrics
      ORDER BY block_number DESC
      LIMIT $1
    `, [limit]);

    // Get average time to QC
    const avgResult = await query(`
      SELECT 
        AVG(time_to_qc_ms) as avg_time_to_qc,
        COUNT(*) FILTER (WHERE qc_valid = true) as valid_count,
        COUNT(*) as total_count
      FROM skynet.qc_metrics
      WHERE collected_at > NOW() - INTERVAL '1 hour'
    `);

    let stats: QCStats = {
      latestBlock: 0,
      latestQCValid: false,
      signatureCount: 0,
      thresholdRequired: 0,
      thresholdPercent: 0,
      timeToQC: 0,
      averageTimeToQC: 0,
      qcRate: 0,
      recentQCs: [],
      measured: false,
    };

    if (latestResult.rows.length > 0) {
      const latest = latestResult.rows[0];
      const avgData = avgResult.rows[0];
      
      stats = {
        latestBlock: parseInt(latest.block_number),
        latestQCValid: latest.qc_valid,
        signatureCount: latest.signature_count,
        thresholdRequired: latest.threshold_required,
        thresholdPercent: latest.threshold_required > 0 
          ? Math.round((latest.signature_count / latest.threshold_required) * 100)
          : 0,
        timeToQC: latest.time_to_qc_ms || 0,
        averageTimeToQC: avgData?.avg_time_to_qc 
          ? parseFloat(parseFloat(avgData.avg_time_to_qc).toFixed(2))
          : 0,
        qcRate: avgData?.total_count > 0
          ? Math.round((parseInt(avgData.valid_count) / parseInt(avgData.total_count)) * 100)
          : 0,
        recentQCs: recentResult.rows.map(r => ({
          blockNumber: parseInt(r.block_number),
          valid: r.qc_valid,
          signatures: r.signature_count,
          timeToQC: r.time_to_qc_ms || 0
        })),
        measured: true,
      };
    }

    // Fallback to node_metrics if no qc_metrics data
    if (stats.latestBlock === 0) {
      const fallbackResult = await query(`
        SELECT
          block_height,
          qc_valid,
          qc_signatures,
          qc_threshold,
          collected_at
        FROM skynet.node_metrics
        WHERE block_height IS NOT NULL AND qc_valid IS NOT NULL
        ORDER BY collected_at DESC
        LIMIT 1
      `);

      if (fallbackResult.rows.length > 0) {
        const row = fallbackResult.rows[0];
        stats = {
          ...stats,
          latestBlock: parseInt(row.block_height),
          latestQCValid: row.qc_valid,
          signatureCount: row.qc_signatures || 0,
          thresholdRequired: row.qc_threshold || 0,
          thresholdPercent: row.qc_threshold > 0
            ? Math.round((row.qc_signatures / row.qc_threshold) * 100)
            : 0,
          measured: true,
        };
      }
    }

    if (!stats.measured) {
      // #883: neither skynet.qc_metrics nor the node_metrics fallback ever
      // produced a row — same reasoning and wording as the qcValidity
      // component in app/api/v1/consensus/health-score/route.ts,
      // services/consensus-war-room.ts and
      // app/api/v1/consensus/validators/route.ts, so all four consumers of
      // "is QC measured" agree on what that means.
      stats = {
        ...stats,
        unmeasuredReason:
          'no QC data source: skynet.qc_metrics is empty and node_metrics.qc_valid is NULL in every row (no writer)',
      };
    }

    return NextResponse.json({
      success: true,
      data: stats,
      timestamp: new Date().toISOString()
    }, {
      headers: {
        'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=5'
      }
    });
  } catch (error: any) {
    console.error('QC stats error:', error.message);
    return NextResponse.json({
      success: false,
      error: error.message
    }, { status: 500 });
  }
}
