import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  authenticateRequest,
  unauthorizedResponse,
  forbiddenResponse,
  badRequestResponse,
  notFoundResponse,
  serverErrorResponse,
  hasPermission,
  isDashboardReadRequest,
} from '@/lib/auth';
import { ProtocolUpgradeUpdateSchema } from '@/lib/validation';
import { memDelPrefix } from '@/lib/cache';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

function tableMissing(error: any): boolean {
  return error?.code === '42P01';
}

function parseId(raw: string): number | null {
  const id = parseInt(raw, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * GET /api/v1/upgrades/[id] — single descriptor (read-only).
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { id: rawId } = await context.params;
    const id = parseId(rawId);
    if (id === null) return badRequestResponse('Invalid upgrade id');

    const result = await query(
      `SELECT id, name, network, target_block, target_time, min_client_versions,
              status, notes, created_at, updated_at
       FROM skynet.protocol_upgrades WHERE id = $1`,
      [id]
    );
    if (result.rows.length === 0) return notFoundResponse('Upgrade');

    return NextResponse.json({ success: true, data: result.rows[0] });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'protocol_upgrades table missing — run migration 111' },
        { status: 503 }
      );
    }
    console.error('Get upgrade error:', error?.message);
    return serverErrorResponse();
  }
}

/**
 * PATCH /api/v1/upgrades/[id] — partial update. Admin permission required.
 */
export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const { id: rawId } = await context.params;
    const id = parseId(rawId);
    if (id === null) return badRequestResponse('Invalid upgrade id');

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return badRequestResponse('Invalid JSON body');
    }

    const parsed = ProtocolUpgradeUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return badRequestResponse(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const data = parsed.data;

    // Whitelist-based partial update — only schema fields are ever set.
    const columnMap: Record<string, string> = {
      name: 'name',
      network: 'network',
      targetBlock: 'target_block',
      targetTime: 'target_time',
      minClientVersions: 'min_client_versions',
      status: 'status',
      notes: 'notes',
    };
    const sets: string[] = [];
    const params: any[] = [];
    for (const [key, column] of Object.entries(columnMap)) {
      if ((data as any)[key] !== undefined) {
        params.push(key === 'minClientVersions' ? JSON.stringify((data as any)[key]) : (data as any)[key]);
        sets.push(`${column} = $${params.length}`);
      }
    }
    if (sets.length === 0) return badRequestResponse('No updatable fields provided');

    params.push(id);
    const result = await query(
      `UPDATE skynet.protocol_upgrades SET ${sets.join(', ')}
       WHERE id = $${params.length}
       RETURNING id, name, network, target_block, target_time, min_client_versions,
                 status, notes, created_at, updated_at`,
      params
    );
    if (result.rows.length === 0) return notFoundResponse('Upgrade');

    memDelPrefix('skynet:network-upgrades:');
    return NextResponse.json({ success: true, data: result.rows[0] });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'protocol_upgrades table missing — run migration 111' },
        { status: 503 }
      );
    }
    console.error('Update upgrade error:', error?.message);
    return serverErrorResponse();
  }
}

/**
 * DELETE /api/v1/upgrades/[id] — remove a descriptor. Admin permission required.
 */
export async function DELETE(request: NextRequest, context: RouteContext) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const { id: rawId } = await context.params;
    const id = parseId(rawId);
    if (id === null) return badRequestResponse('Invalid upgrade id');

    const result = await query(
      `DELETE FROM skynet.protocol_upgrades WHERE id = $1 RETURNING id`,
      [id]
    );
    if (result.rows.length === 0) return notFoundResponse('Upgrade');

    memDelPrefix('skynet:network-upgrades:');
    return NextResponse.json({ success: true, data: { id } });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'protocol_upgrades table missing — run migration 111' },
        { status: 503 }
      );
    }
    console.error('Delete upgrade error:', error?.message);
    return serverErrorResponse();
  }
}
