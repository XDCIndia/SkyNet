/**
 * POST /api/v1/admin/nodes/[id]/signing (#1152) — body { rotate?: boolean, requireSignature?: boolean }.
 * rotate mints a new HMAC signing secret for the node's active keys and returns it ONCE.
 * requireSignature flips enforcement (default stays off; unsigned requests keep working).
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import crypto from 'crypto';
import { query } from '@/lib/db';
import { authenticateRequest, requirePermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { resetSigningCache } from '@/lib/ingest/request-guard';
import { auditLog, extractRequestMeta } from '@/services/audit-log';

export const dynamic = 'force-dynamic';

const Body = z.object({ rotate: z.boolean().optional(), requireSignature: z.boolean().optional() });

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = (await params).id;
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !parsed.success) {
    return NextResponse.json({ success: false, error: 'Validation failed' }, { status: 400 });
  }
  const { rotate, requireSignature } = parsed.data;
  if (!rotate && requireSignature === undefined) {
    return NextResponse.json({ success: false, error: 'Nothing to change' }, { status: 400 });
  }
  const secret = rotate ? crypto.randomBytes(32).toString('hex') : null;
  const res = await query(
    `UPDATE skynet.api_keys
        SET signing_secret = COALESCE($2, signing_secret),
            require_signature = COALESCE($3, require_signature)
      WHERE node_id = $1 AND is_active = true RETURNING id`,
    [id, secret, requireSignature ?? null],
  );
  if (res.rows.length === 0) {
    return NextResponse.json({ success: false, error: 'No active key for node' }, { status: 404 });
  }
  resetSigningCache();
  await auditLog({
    actor: extractRequestMeta(request).actor,
    action: 'node.signing.update',
    targetType: 'node',
    targetId: id,
    metadata: { rotated: Boolean(rotate), requireSignature: requireSignature ?? null },
  });
  return NextResponse.json({ success: true, data: { keys: res.rows.length, ...(secret ? { signingSecret: secret } : {}) } });
}
