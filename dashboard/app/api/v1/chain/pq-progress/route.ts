import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { getChainTip } from '@/lib/chain-tip';
import { PQ_CHAIN_IDS } from '@/lib/pq-declarations';
import { PQ_PROGRESS_CHAIN_IDS, buildPqProgress, type TipInput } from '@/lib/pq-progress';
import { getPqStatus, type PqStatusResult } from '@/lib/pq-status';

/**
 * GET /api/v1/chain/pq-progress
 * Stage per chain per dimension, "two levels" counts and PQ milestones
 * (lib/pq-progress.ts). Live inputs are the observed chain tips and the
 * per-layer PQ measurement; a failed input is listed in `errors` and the
 * affected cells fall back to schedule/declaration evidence or "Not tracked".
 */
export async function GET() {
  const errors: string[] = [];
  const tips: Record<number, TipInput> = {};
  const statuses: Record<number, PqStatusResult> = {};
  let tipFailures = 0;
  await Promise.all([
    ...PQ_PROGRESS_CHAIN_IDS.map((id) => getChainTip(id).then((t) => { tips[id] = t; }, () => { tipFailures++; })),
    ...PQ_CHAIN_IDS.map((id) => getPqStatus(id).then((s) => { statuses[id] = s; }, () => { errors.push(`PQ measurement unavailable for chain ${id}`); })),
  ]);
  if (tipFailures) errors.push(`Chain tip unavailable for ${tipFailures} of ${PQ_PROGRESS_CHAIN_IDS.length} chains`);
  return NextResponse.json(
    { success: true, data: buildPqProgress({ tips, statuses, errors }) },
    { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } }
  );
}
