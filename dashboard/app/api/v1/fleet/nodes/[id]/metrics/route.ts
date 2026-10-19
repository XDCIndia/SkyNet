import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { NODE_METRICS_BUCKETED_SQL } from '@/lib/db/queries/node-metrics';

// GET /api/nodes/[id]/metrics - Get historical metrics for charts
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    
    // Parse query parameters
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    const interval = searchParams.get('interval') || '5m'; // 1m, 5m, 15m, 1h

    // Validate node exists
    const nodeCheck = await query(
      'SELECT id FROM skynet.nodes WHERE id = $1',
      [id]
    );
    
    if (nodeCheck.rowCount === 0) {
      return NextResponse.json(
        { error: 'Node not found' },
        { status: 404 }
      );
    }

    // Build time range
    let timeFilter = '';
    const queryParams: (string | Date)[] = [id];

    if (from && to) {
      timeFilter = 'AND collected_at BETWEEN $2 AND $3';
      queryParams.push(new Date(from), new Date(to));
    } else if (from) {
      timeFilter = 'AND collected_at >= $2';
      queryParams.push(new Date(from));
    } else {
      // Default to last 24 hours
      timeFilter = 'AND collected_at > NOW() - INTERVAL \'24 hours\'';
    }

    // Determine bucketing based on interval
    let bucketExpr: string;
    switch (interval) {
      case '1m':
        bucketExpr = "date_trunc('minute', collected_at)";
        break;
      case '15m':
        bucketExpr = "date_trunc('hour', collected_at) + INTERVAL '15 min' * (EXTRACT(minute FROM collected_at)::int / 15)";
        break;
      case '1h':
        bucketExpr = "date_trunc('hour', collected_at)";
        break;
      case '5m':
      default:
        bucketExpr = "date_trunc('hour', collected_at) + INTERVAL '5 min' * (EXTRACT(minute FROM collected_at)::int / 5)";
        break;
    }

    const result = await query(NODE_METRICS_BUCKETED_SQL(bucketExpr, timeFilter), queryParams);

    return NextResponse.json({
      nodeId: id,
      interval,
      data: result.rows,
      dataPoints: result.rowCount,
    });
  } catch (error) {
    console.error('Error fetching node metrics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch metrics' },
      { status: 500 }
    );
  }
}
