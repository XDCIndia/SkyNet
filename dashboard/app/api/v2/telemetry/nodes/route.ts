import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { DEFAULT_CHAIN_ID } from '@/lib/chains';

export async function GET(req: NextRequest) {
  // #826: default comes from the chain registry, not a bare literal — this
  // is a query-param default only (any chainId still works via ?chainId=),
  // never a gate.
  const chainId = req.nextUrl.searchParams.get('chainId') ?? String(DEFAULT_CHAIN_ID);
  const nodes = await query(
    `SELECT node_name, client_type, chain_id, block_number, peer_count, version, last_report
     FROM community_nodes WHERE chain_id = $1 AND last_report > NOW() - INTERVAL '1 hour'
     ORDER BY block_number DESC`,
    [parseInt(chainId)]
  );
  return NextResponse.json({ chainId, count: nodes.rows.length, nodes: nodes.rows });
}
