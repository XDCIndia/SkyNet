import { NextRequest, NextResponse } from 'next/server';
import { withTransaction } from '@/lib/db';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { auditLogTx, extractRequestMeta } from '@/services/audit-log';
import { z } from 'zod';

// #892: sentinel thrown inside a withTransaction() callback below when the
// requested peer isn't in the state we expect (already banned / not found),
// so the outer catch can tell "nothing to do" apart from a genuine failure.
class PeerBanConflictError extends Error {}
class PeerNotFoundError extends Error {}

const BanPeerBodySchema = z.object({
  enode: z.string().min(1).regex(/^enode:\/\//, 'Must be a valid enode URL'),
  ip: z.string().max(45).optional(),
  reason: z.string().max(200).optional(),
});

// POST /api/peers/ban - Ban a peer (admin only — same blast radius as the
// #547 class: auth.valid alone is defeated by anonymous self-issued node keys,
// and banning fires admin_removePeer at the fleet RPC)
export async function POST(request: NextRequest) {
  try {
    // Authenticate request
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin access required');
    }

    const body = await request.json();
    const validation = BanPeerBodySchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: validation.error.errors },
        { status: 400 }
      );
    }
    const { enode, ip, reason } = validation.data;
    const meta = extractRequestMeta(request, auth);

    // #892: the ban row and its audit entry now commit atomically. Unlike
    // node.delete/peer.inject, this mutation is a single INSERT that has not
    // committed by the time we'd write the audit row, so a real fail-closed
    // option exists with no risk of divergence: if auditLogTx() throws,
    // withTransaction() rolls back the INSERT along with it — the peer is
    // not left "banned in the DB but unaudited". The best-effort RPC call to
    // the node is unaffected either way (see comment below) and runs after
    // commit, since it was already documented as non-critical.
    let banned: Record<string, unknown>;
    try {
      banned = await withTransaction(async (client) => {
        const result = await client.query(
          `INSERT INTO skynet.banned_peers (enode, remote_ip, reason, banned_by)
           VALUES ($1, $2, $3, 'manual')
           ON CONFLICT (enode) DO NOTHING
           RETURNING *`,
          [enode, ip || null, reason || 'Manual ban']
        );

        if (result.rowCount === 0) {
          throw new PeerBanConflictError();
        }

        const row = result.rows[0];

        await auditLogTx(client, {
          actor: meta.actor,
          action: 'peer.ban',
          targetType: 'peer',
          targetId: enode,
          targetName: enode,
          metadata: { ip: ip ?? undefined, reason: reason ?? undefined },
          ipAddress: meta.ipAddress ?? undefined,
          userAgent: meta.userAgent ?? undefined,
        });

        return row;
      });
    } catch (error) {
      if (error instanceof PeerBanConflictError) {
        return NextResponse.json(
          { error: 'Peer already banned' },
          { status: 409 }
        );
      }
      throw error;
    }

    // Attempt to remove from node's peer list via RPC. Non-critical and
    // unrelated to the audit guarantee above: this has always been
    // best-effort (the peer is already banned in the DB either way), so it
    // runs after the ban+audit transaction commits rather than gating it.
    const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:8989';
    try {
      await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'admin_removePeer',
          params: [enode],
          id: 1,
        }),
      });
    } catch {
      // RPC call failure is non-critical
    }

    return NextResponse.json({
      banned,
      message: 'Peer banned successfully',
    }, { status: 201 });
  } catch (error) {
    console.error('Error banning peer:', error);
    return NextResponse.json(
      { error: 'Failed to ban peer' },
      { status: 500 }
    );
  }
}

// DELETE /api/peers/ban - Unban a peer (admin only — see POST)
export async function DELETE(request: NextRequest) {
  try {
    // Authenticate request
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin access required');
    }

    const { searchParams } = new URL(request.url);
    const enode = searchParams.get('enode');
    const id = searchParams.get('id');

    if (!enode && !id) {
      return NextResponse.json(
        { error: 'Must provide enode or id parameter' },
        { status: 400 }
      );
    }

    const meta = extractRequestMeta(request, auth);

    // #892: same reasoning as POST above — the DELETE and its audit entry
    // commit atomically, so a failed audit write rolls back the unban too
    // instead of leaving the peer silently un-audited.
    let unbanned: Record<string, unknown>;
    try {
      unbanned = await withTransaction(async (client) => {
        const result = id
          ? await client.query('DELETE FROM skynet.banned_peers WHERE id = $1 RETURNING *', [id])
          : await client.query('DELETE FROM skynet.banned_peers WHERE enode = $1 RETURNING *', [enode]);

        if (result.rowCount === 0) {
          throw new PeerNotFoundError();
        }

        const row = result.rows[0];

        await auditLogTx(client, {
          actor: meta.actor,
          action: 'peer.unban',
          targetType: 'peer',
          targetId: String(row.enode ?? id ?? enode),
          targetName: row.enode ?? undefined,
          metadata: {},
          ipAddress: meta.ipAddress ?? undefined,
          userAgent: meta.userAgent ?? undefined,
        });

        return row;
      });
    } catch (error) {
      if (error instanceof PeerNotFoundError) {
        return NextResponse.json(
          { error: 'Peer not found in ban list' },
          { status: 404 }
        );
      }
      throw error;
    }

    return NextResponse.json({
      unbanned,
      message: 'Peer unbanned successfully',
    });
  } catch (error) {
    console.error('Error unbanning peer:', error);
    return NextResponse.json(
      { error: 'Failed to unban peer' },
      { status: 500 }
    );
  }
}
