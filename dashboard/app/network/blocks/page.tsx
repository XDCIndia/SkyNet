import Atlas from '@/components/atlas/Atlas';
import { Metadata } from 'next';
import BlocksContent from './BlocksContent';

export const metadata: Metadata = {
  title: 'Blocks | XDC SkyNet',
  description: 'Latest blocks per chain with execution and beacon block size',
};

/** /network/blocks — `?net=<chainId>` selects the chain (same shape as /network/upgrades). */
export default async function BlocksPage({
  searchParams,
}: {
  searchParams?: Promise<{ net?: string; classic?: string }>;
}) {
  const params = searchParams ? await searchParams : undefined;
  const net = params?.net?.trim();
  if (params?.classic !== '1' && net && /^\d+$/.test(net)) return <Atlas protocol />;
  return <BlocksContent initialChainId={net && /^\d+$/.test(net) ? Number(net) : 50} />;
}
