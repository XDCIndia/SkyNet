import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { notFound } from 'next/navigation';
import NewWorkspace from '@/components/new/NewWorkspace';
import { fetchAnonStatsNodesPayload } from '@/lib/stats-payload';
import { filterNodesPayloadForChain } from '@/lib/ws-chain-filter';
import { query } from '@/lib/db';
import { logger, safeForLog } from '@/lib/logger';
import { parseNewQuery } from '@/lib/new-workspace';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';

export const metadata: Metadata = {
  title: 'SkyNet New Workspace | XDC Network',
  description: 'An opt-in workspace for network review, node evidence and existing SkyNet tools.',
  robots: { index: false, follow: false },
};
export const revalidate = 10;
// Generated font family names are used only by the /new root. Existing
// document typography and theme settings are not changed.
const newSans = localFont({
  src: '../../../public/brand/fonts/dm-sans-latin-variable.woff2',
  variable: '--font-skynet-new-sans', weight: '100 1000', display: 'swap',
});
const newHeading = localFont({
  src: '../../../public/brand/fonts/manrope-latin-variable.woff2',
  variable: '--font-skynet-new-heading', weight: '200 800', display: 'swap',
});

export default async function NewWorkspacePage({ params, searchParams }: {
  params: Promise<{ path?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const path = (await params).path ?? [];
  if (!(path.length === 0 || (path.length === 1 && ['nodes', 'pages'].includes(path[0] ?? ''))
    || (path.length === 2 && path[0] === 'nodes'))) notFound();
  const selection = parseNewQuery(await searchParams);
  let initialData: StatsNodesPayload | null = null;
  let chainIds: number[] = [];
  try {
    initialData = await fetchAnonStatsNodesPayload(
      text => query(text),
      (view, error) => logger.warn('new_workspace_ssr_view_failed', {
        view, error: safeForLog(error instanceof Error ? error.message : String(error)),
      }),
    );
    if (initialData) {
      chainIds = Array.from(new Set([
        ...initialData.network.map(network => network.chainId),
        ...initialData.nodes.map(node => node.chainId).filter((id): id is number => id != null),
      ])).sort((a, b) => a - b);
      if (!initialData.network.length && !initialData.nodes.length) initialData = null;
      else if (selection.net !== 'all') initialData = filterNodesPayloadForChain(initialData, selection.net);
    }
  } catch (error) {
    logger.warn('new_workspace_ssr_failed', { error: safeForLog(error instanceof Error ? error.message : String(error)) });
    initialData = null;
    chainIds = [];
  }
  // Changing scope must discard the previous chain's socket data and age.
  return <NewWorkspace key={String(selection.net)} initialData={initialData} initialChainIds={chainIds} path={path} fontClassName={`${newSans.variable} ${newHeading.variable}`} />;
}
