import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import crypto from 'crypto';

/**
 * Cron endpoint for data retention cleanup
 * Issue #281: Implement data retention policy
 * 
 * Configure Vercel Cron or external cron to call daily:
 * curl -X POST https://xdc.openscan.ai/api/cron/cleanup \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    // Verify cron secret — fail closed when unset (#536): previously
    // `Bearer ${undefined}` literally authenticated as "Bearer undefined".
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret) {
      console.error('[Cron Cleanup] CRON_SECRET not configured — refusing to run');
      return NextResponse.json(
        { error: 'Cron not configured' },
        { status: 503 }
      );
    }
    const authHeader = request.headers.get('authorization');
    const expectedAuth = `Bearer ${cronSecret}`;
    const authBuf = Buffer.from(authHeader ?? '');
    const expectedBuf = Buffer.from(expectedAuth);
    const authorized =
      authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);

    if (!authorized) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    // Run cleanup function
    const result = await queryAll('SELECT * FROM skynet.cleanup_old_metrics()');
    
    if (result && result.length > 0) {
      const { metrics_deleted, peers_deleted, incidents_archived } = result[0];
      
      // Log to maintenance_log
      await queryAll(
        `INSERT INTO skynet.maintenance_log 
         (operation, metrics_deleted, peers_deleted, incidents_archived)
         VALUES ('cleanup_old_data', $1, $2, $3)`,
        [metrics_deleted, peers_deleted, incidents_archived]
      );

      return NextResponse.json({
        success: true,
        deleted: {
          metrics: metrics_deleted,
          peers: peers_deleted,
          incidentsArchived: incidents_archived
        },
        timestamp: new Date().toISOString()
      });
    }

    return NextResponse.json({ success: true, deleted: { metrics: 0, peers: 0, incidentsArchived: 0 } });

  } catch (error: any) {
    console.error('[Cron Cleanup Error]', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}

// GET for status check — gated (#536): maintenance_log is ops-internal.
export async function GET(request: NextRequest) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret) {
      return NextResponse.json(
        { error: 'Cron not configured' },
        { status: 503 }
      );
    }
    const authHeader = request.headers.get('authorization');
    const expectedAuth = `Bearer ${cronSecret}`;
    const authBuf = Buffer.from(authHeader ?? '');
    const expectedBuf = Buffer.from(expectedAuth);
    const authorized =
      authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);
    if (!authorized) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    const recentRuns = await queryAll(
      'SELECT * FROM skynet.maintenance_log ORDER BY executed_at DESC LIMIT 5'
    );
    
    return NextResponse.json({
      success: true,
      recentRuns: recentRuns || []
    });
  } catch (error: any) {
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
