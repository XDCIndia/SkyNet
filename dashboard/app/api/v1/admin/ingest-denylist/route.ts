/**
 * GET  /api/v1/admin/ingest-denylist — list entries (#1141).
 * POST /api/v1/admin/ingest-denylist — add an entry { kind, value, reason?, expiresAt? }.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isIP } from 'node:net';
import { query } from '@/lib/db';
import { authenticateRequest, requirePermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { resetDenylistCache } from '@/lib/ingest/denylist';
import { auditLog, extractRequestMeta } from '@/services/audit-log';

export const dynamic = 'force-dynamic';

const DenylistCreateSchema = z
  .object({
    kind: z.enum(['ip', 'cidr', 'node_id', 'chain_pattern']),
    value: z.string().trim().min(1).max(255),
    reason: z.string().max(500).optional(),
    expiresAt: z.string().datetime().optional(),
  })
  .superRefine((d, ctx) => {
    const bad = (m: string) => ctx.addIssue({ code: 'custom', path: ['value'], message: m });
    if (d.kind === 'ip' && !isIP(d.value)) bad('not a valid IP address');
    if (d.kind === 'cidr') {
      const [net, p] = d.value.split('/');
      const f = isIP(net ?? '');
      const n = Number(p);
      if (!f || !Number.isInteger(n) || n < 0 || n > (f === 6 ? 128 : 32)) bad('not a valid CIDR');
    }
  });

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;
  const res = await query(
    `SELECT id, kind, value, reason, created_by, expires_at, created_at
     FROM skynet.ingest_denylist ORDER BY created_at DESC LIMIT 1000`,
  );
  return NextResponse.json({ success: true, data: res.rows });
}

export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const parsed = DenylistCreateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Validation failed', details: parsed.error.errors }, { status: 400 });
  }
  const d = parsed.data;
  const meta = extractRequestMeta(request);
  const res = await query(
    `INSERT INTO skynet.ingest_denylist (kind, value, reason, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (kind, value) DO UPDATE SET reason = EXCLUDED.reason, expires_at = EXCLUDED.expires_at
     RETURNING id, kind, value, reason, created_by, expires_at, created_at`,
    [d.kind, d.value, d.reason ?? null, meta.actor, d.expiresAt ?? null],
  );
  resetDenylistCache();
  await auditLog({
    actor: meta.actor,
    action: 'ingest_denylist.add',
    targetType: 'ingest_denylist',
    targetId: String(res.rows[0].id),
    metadata: { kind: d.kind, value: d.value },
  });
  return NextResponse.json({ success: true, data: res.rows[0] }, { status: 201 });
}
