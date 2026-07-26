import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Activity, Link2Off } from 'lucide-react';
import StatsSummaryTiles from '@/components/stats/StatsSummaryTiles';
import StatsNodeTable from '@/components/stats/StatsNodeTable';
import { query } from '@/lib/db';
import { logger, safeForLog } from '@/lib/logger';
import {
  evaluateShareLink,
  fetchShareLinkByToken,
  fetchShareStatsPayload,
  isValidShareTokenFormat,
} from '@/lib/share-links';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

// Public share links must always reflect the current link state (a revoked
// link must stop serving data immediately) and current fleet stats.
export const dynamic = 'force-dynamic';

interface SharePageProps {
  params: Promise<{ token: string }>;
}

/**
 * /share/[token] — public, read-only, auth-free stats view (issue #500).
 *
 * Renders a curated subset of /stats (network summary + node table) from
 * the masked anonymous payload with the ip field nulled (see
 * lib/share-links). No cookies, no session, no WebSocket — the token in
 * the URL is the sole capability. Token strings are never logged.
 */

async function loadLink(token: string) {
  try {
    return await fetchShareLinkByToken((text, params) => query(text, params), token);
  } catch (error) {
    // Table missing pre-migration or a transient DB error must not 500 the
    // public surface — treat as not found.
    logger.error(
      'share_link_lookup_failed',
      error instanceof Error ? error : new Error(String(error)),
    );
    return null;
  }
}

export async function generateMetadata({ params }: SharePageProps): Promise<Metadata> {
  const { token } = await params;
  if (!isValidShareTokenFormat(token)) return { title: 'Shared stats | XDC SkyNet' };
  const link = await loadLink(token);
  const label = link?.label;
  return {
    title: label ? `${label} | XDC SkyNet` : 'Shared network stats | XDC SkyNet',
    description: 'Read-only shared view of XDC network statistics',
    // Token URLs are capabilities — keep them out of search indexes.
    robots: { index: false, follow: false },
  };
}

/** Per-chain best block, same rules as /stats (stale chains and dead nodes
 *  never seed it) — 'behind' is measured against the node's own chain. */
function computeBestBlocks(payload: StatsNodesPayload): Record<number, number> {
  const map: Record<number, number> = {};
  for (const s of payload.network ?? []) {
    if (s.blocksFresh === false) continue;
    if (s.bestBlock != null) map[s.chainId] = s.bestBlock;
  }
  for (const n of payload.nodes ?? []) {
    if (n.active && n.chainId != null && n.blockNumber != null && n.blockNumber > (map[n.chainId] ?? -1)) {
      map[n.chainId] = n.blockNumber;
    }
  }
  return map;
}

function Unavailable({ reason }: { reason: 'revoked' | 'expired' }) {
  return (
    <div className="min-h-screen bg-[var(--bg-body)] flex items-center justify-center p-6">
      <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-8 max-w-md text-center space-y-3">
        <Link2Off className={`${ICON_EMPTY} mx-auto text-[var(--text-tertiary)]`} aria-hidden="true" />
        <h1 className="text-base font-medium text-[var(--text-primary)]">
          This shared dashboard is no longer available
        </h1>
        <p className="text-sm text-[var(--text-secondary)]">
          {reason === 'revoked'
            ? 'The link was revoked by its owner.'
            : 'The link has expired.'}{' '}
          Ask the owner to create a new share link.
        </p>
      </div>
    </div>
  );
}

export default async function SharePage({ params }: SharePageProps) {
  const { token } = await params;

  // Malformed tokens never reach the DB; unknown ones are a plain 404.
  if (!isValidShareTokenFormat(token)) notFound();

  const link = await loadLink(token);
  const status = evaluateShareLink(link);
  if (status === 'not_found') notFound();
  if (status !== 'active') return <Unavailable reason={status} />;

  let payload: StatsNodesPayload | null = null;
  try {
    payload = await fetchShareStatsPayload(
      (text) => query(text),
      (view, error) =>
        logger.warn('share_ssr_view_query_failed', {
          view,
          error: safeForLog(error instanceof Error ? error.message : String(error)),
        }),
    );
  } catch (error) {
    logger.error(
      'share_ssr_payload_failed',
      error instanceof Error ? error : new Error(String(error)),
    );
    payload = null;
  }

  if (!payload || (payload.network.length === 0 && payload.nodes.length === 0)) {
    return (
      <div className="min-h-screen bg-[var(--bg-body)] flex items-center justify-center p-6">
        <p className="text-base text-[var(--text-secondary)]">
          Network stats are temporarily unavailable — please try again shortly.
        </p>
      </div>
    );
  }

  const chainIds = Array.from(
    new Set([
      ...payload.network.map((s) => s.chainId),
      ...payload.nodes.map((n) => n.chainId).filter((id): id is number => id != null),
    ]),
  ).sort((a, b) => a - b);

  return (
    <div className="min-h-screen bg-[var(--bg-body)]">
      <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto tracking-[-0.15px]">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} aria-hidden="true" />
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">
              {link?.label ?? 'XDC Network Stats'}
            </h1>
          </div>
          <span className="text-xs text-[var(--text-secondary)]">
            Read-only shared snapshot · XDC SkyNet
          </span>
        </header>

        <StatsSummaryTiles nodes={payload} selected="all" networkCount={chainIds.length} />

        <h2 className="text-base font-medium text-[var(--text-secondary)]">Nodes</h2>
        <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl overflow-hidden">
          <StatsNodeTable nodes={payload.nodes} bestBlocks={computeBestBlocks(payload)} />
        </div>
      </div>
    </div>
  );
}
