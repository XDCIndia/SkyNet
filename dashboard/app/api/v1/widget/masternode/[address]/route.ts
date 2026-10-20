/**
 * GET /api/v1/widget/masternode/{address} — #1167
 * Compact widget payload for one masternode. Auth: API key (read/admin) or
 * ?token=<share token>. ?format=json|svg|html. 401/404 carry no detail.
 */
import { NextRequest } from 'next/server';
import { buildMasternodePayload, serveWidget, widgetOptions } from '@/lib/widget-serve';
import { fetchMasternodeWidgetRow } from '@/lib/db/queries/widget';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ADDRESS_RE = /^(0x|xdc)[0-9a-f]{40}$/i;

export const OPTIONS = widgetOptions;

export async function GET(request: NextRequest, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) {
    // Same answer as an unknown address (after auth) — no hint which addresses exist.
    return serveWidget(request, 'widget:mn:invalid', async () => null);
  }
  const addr = '0x' + address.slice(2).toLowerCase();
  return serveWidget(request, `widget:mn:${addr}`, async () => {
    const row = await fetchMasternodeWidgetRow(addr);
    return row ? buildMasternodePayload(row) : null;
  });
}
