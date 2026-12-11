import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { FLEET_HARDWARE_ROWS_NO_VM_SQL, FLEET_HARDWARE_ROWS_SQL } from '@/lib/db/queries/fleet-hardware';
import { buildHardwareDistribution, type HardwareRow } from '@/lib/fleet-hardware';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/fleet/hardware (#1155)
 * Fleet hardware/OS distribution: OS, architecture, kernel, disk-size bucket
 * and VM/bare-metal flag, one count per group, active (non-archived) nodes only.
 */
export async function GET(request: NextRequest) {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
  }

  let rows: HardwareRow[];
  try {
    rows = await queryAll<HardwareRow>(FLEET_HARDWARE_ROWS_SQL);
  } catch (err: any) {
    if (!String(err?.message ?? '').includes('is_virtual')) throw err;
    rows = await queryAll<HardwareRow>(FLEET_HARDWARE_ROWS_NO_VM_SQL); // migration 277 pending
  }

  return NextResponse.json(
    { success: true, data: buildHardwareDistribution(rows), timestamp: new Date().toISOString() },
    { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } },
  );
}
