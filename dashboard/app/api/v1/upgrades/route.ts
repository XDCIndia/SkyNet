import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse,
  badRequestResponse,
  serverErrorResponse,
  hasPermission,
  isDashboardReadRequest,
} from '@/lib/auth';
import { ProtocolUpgradeSchema } from '@/lib/validation';
import { memDelPrefix } from '@/lib/cache';

export const dynamic = 'force-dynamic';

function tableMissing(error: any): boolean {
  return error?.code === '42P01';
}

function invalidateUpgradeCaches(): void {
  memDelPrefix('skynet:network-upgrades:');
}

/**
 * GET /api/v1/upgrades
 * List protocol-upgrade descriptors (issue #502). Read-only for the
 * dashboard and any valid API key; mutations require the admin permission.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const result = await query(
      `SELECT id, name, network, target_block, target_time, min_client_versions,
              status, notes, created_at, updated_at
       FROM skynet.protocol_upgrades
       ORDER BY target_block ASC NULLS LAST, id DESC
       LIMIT 100`
    );

    return NextResponse.json({ success: true, data: result.rows });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'protocol_upgrades table missing — run migration 111' },
        { status: 503 }
      );
    }
    console.error('List upgrades error:', error?.message);
    return serverErrorResponse();
  }
}

/**
 * POST /api/v1/upgrades
 * Create a protocol-upgrade descriptor. Admin permission required.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return badRequestResponse('Invalid JSON body');
    }

    const parsed = ProtocolUpgradeSchema.safeParse(body);
    if (!parsed.success) {
      return badRequestResponse(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const data = parsed.data;

    const result = await query(
      `INSERT INTO skynet.protocol_upgrades
         (name, network, target_block, target_time, min_client_versions, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, network, target_block, target_time, min_client_versions,
                 status, notes, created_at, updated_at`,
      [
        data.name,
        data.network,
        data.targetBlock ?? null,
        data.targetTime ?? null,
        JSON.stringify(data.minClientVersions),
        data.status,
        data.notes ?? null,
      ]
    );

    invalidateUpgradeCaches();
    return NextResponse.json({ success: true, data: result.rows[0] }, { status: 201 });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'protocol_upgrades table missing — run migration 111' },
        { status: 503 }
      );
    }
    console.error('Create upgrade error:', error?.message);
    return serverErrorResponse();
  }
}
