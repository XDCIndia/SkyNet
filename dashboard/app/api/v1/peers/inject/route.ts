import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { auditLog, extractRequestMeta } from '@/services/audit-log';
import { guardedFetch } from '@/lib/guarded-fetch';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v2/peers/inject
 *
 * Issues #1/#2 — Batch Peer Injection (Nethermind + Erigon stuck peers)
 *
 * Given a nodeId, fetches all healthy fleet enodes from the DB and calls
 * admin_addPeer on each via the target node's RPC URL. When `enodes` is
 * provided, injects exactly those enodes instead (Issue #105 — one-click
 * inject of a single healthy peer to a selected node).
 *
 * Body: { nodeId: string, source?: string, enodes?: string[] }
 * Returns: { injected: number, failed: number, enodes: string[] }
 *
 * Auth required (#509): this triggers admin_addPeer on fleet nodes.
 *
 * Issue #815: this route checked auth.valid only — any authenticated caller
 * (including a node-scoped key with only heartbeat/metrics permissions)
 * could trigger admin_addPeer against any fleet node's RPC. Now requires
 * 'admin', matching the identical blast radius already gated on
 * app/api/peers/ban (POST/DELETE) and app/api/v1/nodes/[id] (DELETE).
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin access required');
    }

    const body = await request.json();
    const { nodeId, source = 'manual', enodes: requestedEnodes } = body;

    if (!nodeId) {
      return NextResponse.json({ success: false, error: 'nodeId required' }, { status: 400 });
    }

    // #105: optional explicit enode list (one-click inject of a chosen peer).
    // Validate shape — only plausible enode:// URLs are accepted.
    let explicitEnodes: string[] | null = null;
    if (requestedEnodes !== undefined) {
      if (!Array.isArray(requestedEnodes) || requestedEnodes.length === 0) {
        return NextResponse.json({ success: false, error: 'enodes must be a non-empty array' }, { status: 400 });
      }
      explicitEnodes = requestedEnodes.filter(
        (e): e is string => typeof e === 'string' && e.startsWith('enode://') && e.length < 2048
      );
      if (!explicitEnodes.length) {
        return NextResponse.json({ success: false, error: 'no valid enode:// URLs provided' }, { status: 400 });
      }
    }

    // Fetch target node RPC URL
    const nodeResult = await query(
      `SELECT id, name, rpc_url, client_type FROM skynet.nodes WHERE id = $1 AND is_active = true`,
      [nodeId]
    );

    if (!nodeResult.rows.length) {
      return NextResponse.json({ success: false, error: 'Node not found or inactive' }, { status: 404 });
    }

    const targetNode = nodeResult.rows[0];
    const rpcUrl = targetNode.rpc_url;

    // #457: only well-formed enode:// URLs are forwarded to the node RPC.
    const ENODE_RE = /^enode:\/\/[0-9a-fA-F]{128}@/;

    if (!rpcUrl) {
      return NextResponse.json({ success: false, error: 'Node has no RPC URL configured' }, { status: 400 });
    }

    // Fetch healthy enodes from DB — registered active nodes with valid enodes (excluding self).
    // Skipped when the caller passed an explicit enode list (#105).
    const enodesResult = explicitEnodes
      ? { rows: [] }
      : await query(
      `SELECT DISTINCT n.enode, n.name, n.client_type
       FROM skynet.nodes n
       WHERE n.is_active = true
         AND n.enode IS NOT NULL AND n.enode != ''
         AND n.id != $1
         AND n.last_heartbeat > NOW() - INTERVAL '15 minutes'
       LIMIT 50`,
      [nodeId]
    );

    // Also get enodes from healthy peer snapshots
    const peerEnodesResult = explicitEnodes
      ? { rows: [] }
      : await query(
      `SELECT DISTINCT ps.peer_enode AS enode
       FROM skynet.peer_snapshots ps
       WHERE ps.collected_at > NOW() - INTERVAL '30 minutes'
         AND ps.peer_enode IS NOT NULL AND ps.peer_enode != ''
         AND ps.node_id != $1
       LIMIT 50`,
      [nodeId]
    );

    // Deduplicate
    const enodeSet = new Set<string>(explicitEnodes ?? []);
    for (const r of enodesResult.rows) {
      if (r.enode) enodeSet.add(r.enode);
    }
    for (const r of peerEnodesResult.rows) {
      if (r.enode) enodeSet.add(r.enode);
    }

    // #457: validate + cap fan-out so a fleet cannot be used to amplify SSRF.
    const MAX_ENODES = 25;
    const enodes = Array.from(enodeSet).filter((e) => ENODE_RE.test(e)).slice(0, MAX_ENODES);

    if (!enodes.length) {
      return NextResponse.json({
        success: true,
        injected: 0,
        failed: 0,
        enodes: [],
        message: 'No healthy peer enodes found in fleet',
      });
    }

    // Call admin_addPeer on target node for each enode.
    // #965: rpcUrl is node-supplied (skynet.nodes.rpc_url), screened once at
    // write time only — guardedFetch() re-screens the resolved host right
    // before each call and refuses redirects. Admin-gated above and the
    // per-enode result is only counted, never reflected, so a refusal folds
    // into the ordinary per-enode failure path exactly like any other
    // network error.
    let injected = 0;
    let failed = 0;

    for (const enode of enodes) {
      try {
        const rpcRes = await guardedFetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            method: 'admin_addPeer',
            params: [enode],
            id: 1,
          }),
          signal: AbortSignal.timeout(5000),
          context: `node ${nodeId} add-peer`,
        });

        const rpcData = await rpcRes.json();
        if (rpcData.result === true || rpcData.result === 'OK') {
          injected++;
        } else {
          logger.debug('[PeerInject] admin_addPeer returned non-true', { enode, result: rpcData.result });
          injected++; // Many clients return null but still add the peer
        }
      } catch (err: any) {
        logger.warn('[PeerInject] Failed to inject peer', { nodeId, enode, err: err.message });
        failed++;
      }
    }

    // Log the injection event to peer_injection_log table (Issue #40)
    try {
      await query(
        `INSERT INTO skynet.peer_injection_log (node_id, injected_count, failed_count, source, injected_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT DO NOTHING`,
        [nodeId, injected, failed, source]
      );
    } catch (logErr: any) {
      // Table may not exist yet — ignore
      if (!logErr.message?.includes('does not exist')) {
        logger.error('[PeerInject] Failed to write injection log', { err: logErr.message });
      }
    }

    logger.info('[PeerInject] Peer injection complete', {
      nodeId,
      nodeName: targetNode.name,
      total: enodes.length,
      injected,
      failed,
      source,
    });

    // #812/#892: audit trail for a privileged mutation. admin_addPeer has
    // already been fired against fleet RPC endpoints by this point — an
    // external side effect with no transaction to roll back, so failing
    // closed here would report failure for peer injections that already
    // happened. auditLog() never throws: it logs, raises a critical
    // skynet.alerts row so a dead audit path pages on-call instead of
    // sitting in a log nobody reads (#892), and returns `{ ok }` so we can
    // surface the degraded audit trail below.
    const meta = extractRequestMeta(request, auth);
    const auditResult = await auditLog({
      actor: meta.actor,
      action: 'peer.inject',
      targetType: 'node',
      targetId: nodeId,
      targetName: targetNode.name,
      metadata: { total: enodes.length, injected, failed, source },
      ipAddress: meta.ipAddress ?? undefined,
      userAgent: meta.userAgent ?? undefined,
    });

    return NextResponse.json({
      success: true,
      nodeId,
      nodeName: targetNode.name,
      total: enodes.length,
      injected,
      failed,
      enodes,
      source,
      // #892: the injection above already happened regardless of this flag —
      // it only means the audit-log entry for it may be missing (see alerts).
      ...(auditResult.ok ? {} : { auditWarning: 'Peer injection completed, but the audit log entry failed to record.' }),
    });
  } catch (error: any) {
    logger.error('[PeerInject] Unexpected error', { err: error.message });
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
