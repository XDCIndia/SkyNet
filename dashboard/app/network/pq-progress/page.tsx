import { Metadata } from 'next';
import PqProgressContent from './PqProgressContent';
import '@/app/stats/observatory/observatory.css';
import './pq-progress.css';

export const metadata: Metadata = {
  title: 'PQ progress | XDC SkyNet',
  description: 'Post-quantum progress per chain on SkyNet: stage per dimension and upcoming PQ milestones, each with its source',
};

/** /network/pq-progress — `?net=<chainId>` highlights a chain (same shape as /network/upgrades). */
export default async function PqProgressPage({
  searchParams,
}: {
  searchParams?: Promise<{ net?: string }>;
}) {
  const params = searchParams ? await searchParams : undefined;
  const net = params?.net?.trim();
  return <PqProgressContent focusChainId={net && /^\d+$/.test(net) ? Number(net) : undefined} />;
}
