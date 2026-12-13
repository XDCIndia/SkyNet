/**
 * Public Telemetry — Accept community node reports
 * Issue: https://github.com/XDCIndia/SkyNet/issues/65
 * Rate limit: 1 report/min per IP
 *
 * #1062: this route performed 2 writes to skynet.community_nodes with no
 * authentication at all. lib/csrf.ts's Bearer-header CSRF exemption (#304)
 * is only safe under the assumption written right next to it — "the route's
 * own authenticateRequest() still validates the Bearer value." This route
 * didn't call it, so `Authorization: Bearer <anything>` (value never
 * checked) passed CSRF and then hit a handler with no auth of its own —
 * CSRF was the only gate, and CSRF is not authentication.
 *
 * Fix: require the same node-scoped API-key credential the sibling
 * /api/v1/nodes/[id]/heartbeat and /api/v2/telemetry/push (#535) routes
 * use, via the shared authenticateRequest(). 'metrics' permission (not
 * '*'/admin) is the least-privileged fit: this ingests a self-reported
 * liveness sample, the same trust class as heartbeat/push, both of which
 * also gate on 'metrics'/node-scoped keys rather than an admin permission.
 *
 * Known tension with this route's original intent (see #65 below): #65
 * asked for a channel for community-run masternodes — outside XDCIndia's
 * fleet and holding no SkyNet-issued API key — to self-report. Requiring a
 * fleet API key here defeats that for any such caller. No caller of this
 * route (fleet or community) was found anywhere in this repo, including the
 * Go agent under agent/ (which reports over /api/v1/nodes/heartbeat, not
 * this route), so nothing in-repo breaks — see the PR description for the
 * full search and the resulting recommendation.
 */
import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';

const rateLimit = new Map<string, number>(); // IP → last report timestamp

export async function POST(req: NextRequest) {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  if (!hasPermission(auth, 'metrics')) {
    return forbiddenResponse('metrics permission required');
  }

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0] ?? req.headers.get('x-real-ip') ?? 'unknown';
  const now = Date.now();
  const last = rateLimit.get(ip) ?? 0;
  if (now - last < 60000) {
    return NextResponse.json({ error: 'Rate limited: 1 report/min' }, { status: 429 });
  }
  rateLimit.set(ip, now);

  try {
    const body = await req.json();
    const { nodeName, clientType, chainId, blockNumber, peerCount, version } = body;
    if (!nodeName || !clientType || !chainId) {
      return NextResponse.json({ error: 'nodeName, clientType, chainId required' }, { status: 400 });
    }

    await query(
      `INSERT INTO community_nodes (ip, node_name, client_type, chain_id, block_number, peer_count, version, last_report)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (ip, chain_id) DO UPDATE SET
         node_name = $2, client_type = $3, block_number = $5, peer_count = $6, version = $7, last_report = NOW()`,
      [ip, nodeName, clientType, chainId, blockNumber ?? 0, peerCount ?? 0, version ?? 'unknown']
    );

    return NextResponse.json({ ok: true, message: 'Telemetry recorded' });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
