import type { Metadata } from 'next';
import Observatory from '@/components/observatory/Observatory';
import { fetchAnonStatsNodesPayload } from '@/lib/stats-payload';
import { filterNodesPayloadForChain } from '@/lib/ws-chain-filter';
import { query } from '@/lib/db';
import { logger, safeForLog } from '@/lib/logger';
import { parseNetworkScope } from '@/lib/observatory';
import { parseObservatoryView } from '@/lib/observatory-views';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';
import './observatory.css';
import './observatory-shell.css';

export const metadata: Metadata = {
  title: 'Observatory | XDC SkyNet',
  description: 'Investigate XDC reporting nodes, client diversity and observed block production with XDC SkyNet Observatory.',
};
export const revalidate = 10;

export default async function ObservatoryPage({ searchParams }: {
  searchParams?: Promise<{ net?: string; client?: string; country?: string; view?: string }>;
}) {
  const params = await searchParams;
  const scope = parseNetworkScope(params?.net);
  let initialData: StatsNodesPayload | null = null;
  try {
    initialData = await fetchAnonStatsNodesPayload((text) => query(text), (view, error) => {
      logger.warn('observatory_ssr_view_query_failed', { view, error: safeForLog(String(error)) });
    });
    if (initialData && scope !== 'all') initialData = filterNodesPayloadForChain(initialData, scope);
    if (initialData && !initialData.network.length && !initialData.nodes.length) initialData = null;
  } catch (error) {
    logger.error('observatory_ssr_payload_failed', { error: safeForLog(String(error)) });
  }
  return <Observatory initialData={initialData} initialScope={scope}
    initialView={parseObservatoryView(params?.view)} initialClient={params?.client?.slice(0, 100) || ''} initialCountry={params?.country?.slice(0, 100) || ''} />;
}
