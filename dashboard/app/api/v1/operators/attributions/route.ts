import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  deleteAttribution,
  listAttributions,
  normalizeNodeKey,
  operatorRegistryAvailable,
  upsertManualAttribution,
  validateAttributionInput,
} from '@/lib/operator-attribution';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/operators/attributions
 * POST /api/v1/operators/attributions
 * DELETE /api/v1/operators/attributions
 *
 * Node→operator attributions with source tracking (Issue #646).
 *
 * GET lists stored attributions joined with their operators — a public
 * read (dashboard reads allowed, matching other v1 GETs).
 *
 * POST creates or replaces a manual attribution (`source: 'manual'`,
 * confidence 1.0) and requires a Bearer token. Manual attributions
 * override the clustering heuristics in the operator-diversity report and
 * propagate across heuristic clusters that contain the node. Body:
 * `{ nodeKey, operator, note? }` where `operator` is a registry slug.
 *
 * DELETE removes the attribution for a node key. Body: `{ nodeKey }`.
 *
 * Degrades gracefully: when migration 160 has not been applied, GET answers
 * with `attributions: [], persisted: false` and writes with a 503.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const persisted = await operatorRegistryAvailable();
    const attributions = persisted ? (await listAttributions()) ?? [] : [];

    return NextResponse.json(
      {
        success: true,
        data: { attributions, persisted },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } },
    );
  } catch (error: any) {
    console.error('Error listing operator attributions:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to list operator attributions' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 },
      );
    }

    const validation = validateAttributionInput(body ?? {});
    if (!validation.valid || !validation.value) {
      return NextResponse.json(
        { success: false, error: validation.error ?? 'Invalid attribution input' },
        { status: 400 },
      );
    }

    const { nodeKey, operatorSlug, note } = validation.value;
    const result = await upsertManualAttribution(nodeKey, operatorSlug, note);

    if (result.status === 'unavailable') {
      return NextResponse.json(
        {
          success: false,
          error: 'Operator registry unavailable — migration 160 not applied yet',
          persisted: false,
        },
        { status: 503 },
      );
    }
    if (result.status === 'unknown_operator') {
      return NextResponse.json(
        { success: false, error: `Unknown operator slug '${operatorSlug}'` },
        { status: 404 },
      );
    }

    return NextResponse.json({
      success: true,
      data: { attribution: result.attribution },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error storing operator attribution:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to store operator attribution' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 },
      );
    }

    const nodeKey = normalizeNodeKey(typeof body?.nodeKey === 'string' ? body.nodeKey : '');
    if (nodeKey === '') {
      return NextResponse.json(
        { success: false, error: 'nodeKey is required' },
        { status: 400 },
      );
    }

    const persisted = await operatorRegistryAvailable();
    if (!persisted) {
      return NextResponse.json(
        {
          success: false,
          error: 'Operator registry unavailable — migration 160 not applied yet',
          persisted: false,
        },
        { status: 503 },
      );
    }

    const deleted = await deleteAttribution(nodeKey);
    if (!deleted) {
      return NextResponse.json(
        { success: false, error: `No attribution for node '${nodeKey}'` },
        { status: 404 },
      );
    }

    return NextResponse.json({
      success: true,
      data: { nodeKey, deleted: true },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error deleting operator attribution:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to delete operator attribution' },
      { status: 500 },
    );
  }
}
