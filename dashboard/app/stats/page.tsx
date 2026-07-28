import { Metadata } from 'next';
import StatsPageContent from './StatsPageContent';
import { fetchAnonStatsNodesPayload } from '@/lib/stats-payload';
import { filterNodesPayloadForChain } from '@/lib/ws-chain-filter';
import { query } from '@/lib/db';
import { logger, safeForLog } from '@/lib/logger';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';

export const metadata: Metadata = {
  title: 'Network Stats | XDC SkyNet',
  description: 'Live ethstats-style network statistics for XDC networks — nodes, blocks, propagation and miner activity',
};

// R12: SSR snapshot — the initial HTML carries the ANONYMOUS (IP-masked)
// fleet payload so a first paint shows real tiles/table instead of a
// blank-until-WebSocket page (tracker #13; ethernodes/beaconcha parity).
// Revalidated on the WS broadcast cadence. This also fixes the year-long
// s-maxage the fully-static prerender used to emit (tracker #10).
export const revalidate = 10;

/**
 * /stats — XDCStats consolidation (issue #479, T8).
 *
 * The payload is built by lib/stats-payload — the same SQL, mapping and
 * masking as the WS server's anon frame, so SSR and broadcast can never
 * diverge. A DB failure degrades to initialData=null, which is exactly the
 * pre-SSR behaviour (client waits for the WebSocket).
 */
export default async function StatsPage({
  searchParams,
}: {
  searchParams?: Promise<{ net?: string }>;
}) {
  // `?net=` previously existed only as a client-side WebSocket filter, so the
  // server-rendered payload carried EVERY chain regardless of the parameter.
  // /stats?net=123414 painted 53 nodes from chain 5151 and 36 from 20118 until
  // the second WS frame arrived and narrowed it — and if the socket was slow or
  // blocked, the wrong chains simply stayed on screen. Apply the same filter
  // server-side so the first paint is already correct.
  const params = searchParams ? await searchParams : undefined;
  const netParam = params?.net?.trim();
  const requestedChainId =
    netParam && /^\d+$/.test(netParam) ? Number(netParam) : undefined;

  let initialData: StatsNodesPayload | null = null;
  try {
    initialData = await fetchAnonStatsNodesPayload(
      (text) => query(text),
      (view, error) =>
        logger.warn('stats_ssr_view_query_failed', {
          view,
          error: safeForLog(error instanceof Error ? error.message : String(error)),
        }),
    );
    // Reuse the exact filter the WS server applies, so SSR and the first live
    // frame cannot disagree about what "net=X" means.
    if (initialData && requestedChainId !== undefined) {
      initialData = filterNodesPayloadForChain(initialData, requestedChainId);
    }
  } catch (error) {
    logger.error('stats_ssr_payload_failed', {
      error: safeForLog(error instanceof Error ? error.message : String(error)),
    });
    initialData = null;
  }

  // fetchAnonStatsNodesPayload swallows per-view query errors into empty
  // arrays, so a DB-down render yields a truthy-but-empty payload — which
  // would otherwise paint a dead empty dashboard until ISR regenerates.
  // Treat fully-empty as failure: fall back to the pre-SSR client states
  // (skeleton → WS, or the error panel after failed reconnects).
  if (initialData && initialData.network.length === 0 && initialData.nodes.length === 0) {
    logger.warn('stats_ssr_payload_empty', { reason: 'treating as DB failure' });
    initialData = null;
  }

  return (
    <>
      <noscript>
        <div className="p-8 text-center text-base text-[var(--text-secondary)]">
          Showing a static snapshot of the network — the tiles and table below
          are rendered server-side, but live updates require JavaScript.
        </div>
      </noscript>
      <StatsPageContent initialData={initialData} />
    </>
  );
}
