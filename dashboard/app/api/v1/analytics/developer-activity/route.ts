import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

const DeveloperActivityQuerySchema = z.object({
  range: z.enum(['7d', '30d', '90d']).default('30d'),
});

const RANGE_INTERVAL: Record<'7d' | '30d' | '90d', string> = {
  '7d': '7 days',
  '30d': '30 days',
  '90d': '90 days',
};

/**
 * GET /api/v1/analytics/developer-activity
 *
 * Historical developer-activity series (issue #757) built from the daily
 * snapshots ingested by /api/cron/developer-activity into
 * skynet.developer_activity_snapshots (migration 168). Rendered on the
 * analytics dashboard timeline.
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const params = DeveloperActivityQuerySchema.parse({
    range: searchParams.get('range') || '30d',
  });

  const timeseries = await queryAll(
    `SELECT
       snapshot_day::text as day,
       org,
       commits,
       active_developers as "activeDevelopers",
       repos_tracked as "reposTracked",
       repos_active as "reposActive"
     FROM skynet.developer_activity_snapshots
     WHERE snapshot_day > CURRENT_DATE - $1::interval
     ORDER BY snapshot_day ASC`,
    [RANGE_INTERVAL[params.range]]
  );

  const summary = timeseries.reduce(
    (acc, row: any) => {
      acc.totalCommits += Number(row.commits) || 0;
      acc.peakActiveDevelopers = Math.max(acc.peakActiveDevelopers, Number(row.activeDevelopers) || 0);
      return acc;
    },
    { totalCommits: 0, peakActiveDevelopers: 0 }
  );

  const latest = timeseries[timeseries.length - 1] as any;

  return NextResponse.json({
    success: true,
    data: {
      range: params.range,
      timeseries,
      summary: {
        ...summary,
        org: latest?.org ?? null,
        latestDay: latest?.day ?? null,
        latestCommits: latest ? Number(latest.commits) : 0,
        latestActiveDevelopers: latest ? Number(latest.activeDevelopers) : 0,
        latestReposActive: latest ? Number(latest.reposActive) : 0,
      },
    },
  });
}

export const GET = withErrorHandling(getHandler);
