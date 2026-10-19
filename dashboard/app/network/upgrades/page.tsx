import { Metadata } from 'next';
import NetworkUpgradesContent from './NetworkUpgradesContent';

export const metadata: Metadata = {
  title: 'Network Upgrades | XDC SkyNet',
  description: 'Hard forks applied on each XDC network and their activation blocks',
};

/**
 * /network/upgrades — hard-fork schedule per XDC network.
 * `?net=<chainId>` preselects a network (same deep-link shape as /stats).
 */
export default async function NetworkUpgradesPage({
  searchParams,
}: {
  searchParams?: Promise<{ net?: string }>;
}) {
  const params = searchParams ? await searchParams : undefined;
  const net = params?.net?.trim();
  return <NetworkUpgradesContent initialChainId={net && /^\d+$/.test(net) ? Number(net) : undefined} />;
}
