/**
 * GET /api/v2/admin/broadcasts/audience — dry-run audience count (#499).
 *
 * Powers the compose form's "will reach N nodes on M channels" hint before
 * the admin commits to a blast. Admin-only: fleet size is internal data.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse,
  serverErrorResponse,
  hasPermission,
} from '@/lib/auth';
import { getBlastAudience } from '@/lib/blast';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const audience = await getBlastAudience();
    return NextResponse.json({ success: true, data: audience });
  } catch (error: any) {
    if (error?.code === '42P01' || error?.message?.includes('does not exist')) {
      return NextResponse.json(
        { success: false, error: 'broadcast tables missing — run migrations 118 and 209' },
        { status: 503 }
      );
    }
    logger.error('[Blast] audience count error', {
      message: error?.message ?? String(error),
      code: error?.code,
    });
    return serverErrorResponse();
  }
}
