/** GET /api/v1/admin/nodes/pending — public registrations awaiting approval (#1173). */
import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, requirePermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;
  const res = await query(
    `SELECT id, name, host, email, role, created_at FROM skynet.nodes
     WHERE registration_status = 'pending' ORDER BY created_at ASC LIMIT 500`,
  );
  return NextResponse.json({ success: true, data: res.rows });
}
