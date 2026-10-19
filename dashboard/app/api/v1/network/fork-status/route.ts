import { V1_FORK_STATUS_NODES_SQL, V1_FORK_STATUS_SPLIT_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';

// Hits Postgres at request time — must never be pre-rendered at build.
export const dynamic = 'force-dynamic';

// GET /api/v1/network/fork-status - Check for network forks
// Issue #452 - Network Fork Detection System
export async function GET(request: NextRequest) {
  try {
    // Find the most recent block height with multiple clients reporting
    // and check for hash divergence
    const result = await query(V1_FORK_STATUS_NODES_SQL);

    if (result.rows.length === 0) {
      // No fork detected - get latest block info from all clients for response
      const latestResult = await query(V1_FORK_STATUS_SPLIT_SQL);

      return NextResponse.json({
        forked: false,
        divergenceBlock: null,
        clients: latestResult.rows.map((row: any) => ({
          name: row.name,
          blockHash: row.blockHash,
          blockHeight: parseInt(row.blockHeight)
        }))
      });
    }

    // Fork detected!
    const divergence = result.rows[0];
    const hashGroups = divergence.hash_groups;
    
    // Find the majority hash (if any)
    let majorityHash = '';
    let majorityCount = 0;
    const allClients: any[] = [];
    
    for (const group of hashGroups) {
      const count = group.clients.length;
      if (count > majorityCount) {
        majorityCount = count;
        majorityHash = group.blockHash;
      }
      for (const nodeClient of group.clients) {
        allClients.push({
          name: nodeClient.name,
          blockHash: group.blockHash,
          blockHeight: parseInt(divergence.block_height),
          clientType: nodeClient.clientType
        });
      }
    }

    return NextResponse.json({
      forked: true,
      divergenceBlock: parseInt(divergence.block_height),
      majorityHash: majorityHash,
      clients: allClients
    });

  } catch (error: any) {
    console.error('Error checking fork status:', error);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}
