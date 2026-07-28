import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, hasPermission, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { auditLog, extractRequestMeta } from '@/services/audit-log';
import { z } from 'zod';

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
      return unauthorizedResponse(auth.error);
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

    const result = await query(`
      INSERT INTO skynet.banned_peers (enode, remote_ip, reason, banned_by)
      VALUES ($1, $2, $3, 'manual')
      ON CONFLICT (enode) DO NOTHING
      RETURNING *
    `, [enode, ip || null, reason || 'Manual ban']);

    if (result.rowCount === 0) {
      return NextResponse.json(
        { error: 'Peer already banned' },
        { status: 409 }
      );
    }

    // Attempt to remove from node's peer list via RPC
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

    // #812: audit trail for a privileged mutation. auditLog() swallows its
    // own errors (logged loudly via logger.error inside the service), so a
    // broken audit write can never fail a ban that already committed.
    const meta = extractRequestMeta(request, auth);
    await auditLog({
      actor: meta.actor,
      action: 'peer.ban',
      targetType: 'peer',
      targetId: enode,
      targetName: enode,
      metadata: { ip: ip ?? undefined, reason: reason ?? undefined },
      ipAddress: meta.ipAddress ?? undefined,
      userAgent: meta.userAgent ?? undefined,
    });

    return NextResponse.json({
      banned: result.rows[0],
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
      return unauthorizedResponse(auth.error);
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

    let result;
    if (id) {
      result = await query(
        'DELETE FROM skynet.banned_peers WHERE id = $1 RETURNING *',
        [id]
      );
    } else {
      result = await query(
        'DELETE FROM skynet.banned_peers WHERE enode = $1 RETURNING *',
        [enode]
      );
    }

    if (result.rowCount === 0) {
      return NextResponse.json(
        { error: 'Peer not found in ban list' },
        { status: 404 }
      );
    }

    // #812: audit trail for a privileged mutation.
    const meta = extractRequestMeta(request, auth);
    await auditLog({
      actor: meta.actor,
      action: 'peer.unban',
      targetType: 'peer',
      targetId: String(result.rows[0].enode ?? id ?? enode),
      targetName: result.rows[0].enode ?? undefined,
      metadata: {},
      ipAddress: meta.ipAddress ?? undefined,
      userAgent: meta.userAgent ?? undefined,
    });

    return NextResponse.json({
      unbanned: result.rows[0],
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
