/**
 * Cross-Client Consensus Fingerprint — Issue #429
 *
 * GET /api/v1/consensus/fingerprint?block=<n|latest>
 *
 * Samples every configured client endpoint at one block height, computes the
 * consensus fingerprint (lib/consensus-fingerprint.ts) per client, and
 * returns the comparison report: agreement status, majority fingerprint,
 * divergent clients, and per-field attribution of any divergence.
 *
 * Clients come from CONSENSUS_FINGERPRINT_CLIENTS (JSON [{"name","rpcUrl"}]);
 * when unset only the primary RPC is sampled and the report is 'unattested'
 * (a single client has nothing to be cross-checked against).
 *
 * Auth: dashboard read requests are served without an API key, like
 * /api/v1/clients/cves; everything else needs a valid API key.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { withErrorHandling } from '@/lib/errors';
import { getRpcUrl } from '@/lib/rpc';
import {
  collectConsensusFingerprints,
  parseConsensusClients,
  type ConsensusClientEndpoint,
} from '@/lib/consensus-fingerprint';

const FingerprintQuerySchema = z.object({
  block: z.union([z.literal('latest'), z.coerce.number().int().positive()]).default('latest'),
});

async function getHandler(request: NextRequest) {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
  }

  const params = FingerprintQuerySchema.parse({
    block: request.nextUrl.searchParams.get('block') ?? undefined,
  });

  const configured = parseConsensusClients(process.env.CONSENSUS_FINGERPRINT_CLIENTS);
  const clients: ConsensusClientEndpoint[] =
    configured.length > 0 ? configured : [{ name: 'primary', rpcUrl: getRpcUrl() }];

  const report = await collectConsensusFingerprints(clients, params.block);

  return NextResponse.json({
    success: true,
    data: {
      ...report,
      clients: clients.map((c) => c.name),
      generatedAt: new Date().toISOString(),
    },
  });
}

export const GET = withErrorHandling(getHandler);
