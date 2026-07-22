import { NextRequest, NextResponse } from 'next/server';
import { queryWithResilience, queryAll, queryOne } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, forbiddenResponse, hasPermission } from '@/lib/auth';

// UUID regex validator per RFC 4122
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RESTART_TYPES = new Set(['soft', 'hard', 'container', 'service']);
const RESTART_RESULTS = new Set(['pending', 'success', 'failed']);

/**
 * #446 — restart records feed the auto-heal loop and operator decisions,
 * so writes require authentication. Node-scoped keys may only touch their
 * own node; toggling auto-heal additionally requires an operator key.
 */
async function requireNodeWriteAuth(req: NextRequest, nodeId: string) {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return { error: unauthorizedResponse(auth.error) };
  }
  if (auth.nodeId && auth.nodeId !== nodeId) {
    return { error: forbiddenResponse('API key is not authorized for this node') };
  }
  return { auth };
}

/**
 * GET /api/v1/nodes/[id]/restarts
 * Returns the last 20 restart events for a node.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const nodeId = (await params).id;

  // Validate node ID — reject undefined or non-UUID strings early
  if (!nodeId || nodeId === 'undefined' || !UUID_REGEX.test(nodeId)) {
    return NextResponse.json(
      { error: 'invalid node id' },
      { status: 400 }
    );
  }

  try {
    const rows = await queryAll(
      `SELECT
         id,
         node_id,
         restarted_at,
         reason,
         restart_type,
         result,
         blocks_before,
         blocks_after,
         client_type
       FROM skynet.restart_history
       WHERE node_id = $1
       ORDER BY restarted_at DESC
       LIMIT 20`,
      [nodeId]
    );

    // Also fetch auto_heal_enabled setting for the node
    const nodeRow = await queryOne(
      `SELECT auto_heal_enabled, restart_count, last_restart_at
       FROM skynet.nodes WHERE id = $1`,
      [nodeId]
    );

    return NextResponse.json({
      success: true,
      restarts: rows,
      autoHealEnabled: nodeRow?.auto_heal_enabled ?? true,
      restartCount: nodeRow?.restart_count ?? 0,
      lastRestartAt: nodeRow?.last_restart_at ?? null,
    });
  } catch (err) {
    console.error('[restarts GET] error:', err);
    return NextResponse.json({ success: false, error: 'Failed to fetch restart history' }, { status: 500 });
  }
}

/**
 * POST /api/v1/nodes/[id]/restarts
 * Records a new restart event. Called by SkyOne agent after auto-heal.
 *
 * Body: { reason, restart_type, blocks_before, client_type }
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const nodeId = (await params).id;

  if (!nodeId || !UUID_REGEX.test(nodeId)) {
    return NextResponse.json({ error: 'invalid node id' }, { status: 400 });
  }

  const { error } = await requireNodeWriteAuth(req, nodeId);
  if (error) return error;

  try {
    const body = await req.json();
    const {
      reason = 'unknown',
      restart_type = 'soft',
      blocks_before = null,
      client_type = null,
    } = body;

    // Input validation (#446): bounded strings, allowlisted enums
    const safeReason = String(reason).slice(0, 200);
    const safeType = RESTART_TYPES.has(restart_type) ? restart_type : 'soft';
    const safeBlocks = Number.isInteger(blocks_before) ? blocks_before : null;
    const safeClient = client_type ? String(client_type).slice(0, 50) : null;

    // Insert restart record
    const inserted = await queryOne(
      `INSERT INTO skynet.restart_history
         (node_id, reason, restart_type, result, blocks_before, client_type)
       VALUES ($1, $2, $3, 'pending', $4, $5)
       RETURNING id, restarted_at`,
      [nodeId, safeReason, safeType, safeBlocks, safeClient]
    );

    // Bump restart counter and update last_restart_at on the node
    await queryWithResilience(
      `UPDATE skynet.nodes
       SET restart_count  = COALESCE(restart_count, 0) + 1,
           last_restart_at = NOW()
       WHERE id = $1`,
      [nodeId]
    );

    return NextResponse.json({
      success: true,
      restart: inserted,
    });
  } catch (err) {
    console.error('[restarts POST] error:', err);
    return NextResponse.json({ success: false, error: 'Failed to record restart' }, { status: 500 });
  }
}

/**
 * PATCH /api/v1/nodes/[id]/restarts
 * Update result of a restart (success/failed) once blocks_after is known.
 * Also toggles auto_heal_enabled on the node.
 *
 * Body: { id?, result?, blocks_after?, autoHealEnabled? }
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const nodeId = (await params).id;

  if (!nodeId || !UUID_REGEX.test(nodeId)) {
    return NextResponse.json({ error: 'invalid node id' }, { status: 400 });
  }

  const { auth, error } = await requireNodeWriteAuth(req, nodeId);
  if (error) return error;

  try {
    const body = await req.json();
    const { id: restartId, result, blocks_after, autoHealEnabled } = body;

    if (restartId !== undefined && result) {
      if (!RESTART_RESULTS.has(result)) {
        return NextResponse.json({ error: 'invalid result value' }, { status: 400 });
      }
      await queryWithResilience(
        `UPDATE skynet.restart_history
         SET result = $1, blocks_after = $2
         WHERE id = $3 AND node_id = $4`,
        [result, Number.isInteger(blocks_after) ? blocks_after : null, restartId, nodeId]
      );
    }

    if (autoHealEnabled !== undefined) {
      // Toggling auto-heal changes fleet behavior — operator keys only (#446)
      if (!hasPermission(auth!, '*') && !hasPermission(auth!, 'admin')) {
        return forbiddenResponse('Toggling auto-heal requires an operator API key');
      }
      await queryWithResilience(
        `UPDATE skynet.nodes SET auto_heal_enabled = $1 WHERE id = $2`,
        [Boolean(autoHealEnabled), nodeId]
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('[restarts PATCH] error:', err);
    return NextResponse.json({ success: false, error: 'Failed to update restart' }, { status: 500 });
  }
}
