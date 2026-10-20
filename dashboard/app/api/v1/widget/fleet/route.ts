/**
 * GET /api/v1/widget/fleet — #1167
 * Compact fleet widget. Auth: API key (read/admin) or ?token=<share token>.
 */
import { NextRequest } from 'next/server';
import { fleetStatusFromCounts, serveWidget, widgetOptions } from '@/lib/widget-serve';
import { fetchFleetWidgetRow } from '@/lib/db/queries/widget';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const OPTIONS = widgetOptions;

export async function GET(request: NextRequest) {
  return serveWidget(request, 'widget:fleet', async () => {
    const row = await fetchFleetWidgetRow();
    return {
      status: fleetStatusFromCounts(parseInt(row?.total ?? '0', 10), parseInt(row?.online ?? '0', 10)),
      signing_rate: null,
      last_reward: null,
      unresolved_alerts: parseInt(row?.unresolved_alerts ?? '0', 10) || 0,
      updated_at: new Date().toISOString(),
    };
  });
}
