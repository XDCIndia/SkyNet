/**
 * Genesis upload for the network-upgrades page (#1266).
 *
 * GET    /api/v1/network/genesis?chainId=20200  stored genesis config + derived schedule (public)
 * POST   /api/v1/network/genesis               { genesis, label?, chainId? } — admin; upsert
 * DELETE /api/v1/network/genesis?chainId=20200  admin; remove an upload
 *
 * `genesis` is the whole genesis.json or only its `config` object; only the
 * config is stored. Chains with a built-in schedule (lib/network-upgrades.ts)
 * cannot be overridden (409).
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { query, queryOne } from '@/lib/db';
import { authenticateRequest, requirePermission, unauthorizedResponse } from '@/lib/auth';
import { parseChainIdParam } from '@/lib/validation';
import { getNetworkSchedule } from '@/lib/network-upgrades';
import { extractGenesisConfig, scheduleFromGenesis } from '@/lib/genesis-schedule';
import { auditLog, extractRequestMeta } from '@/services/audit-log';

export const dynamic = 'force-dynamic';

/** A full genesis with a big alloc can be large; the config itself is a few KB. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

const UploadSchema = z
  .object({
    genesis: z.record(z.unknown()),
    label: z.string().trim().min(1).max(64).optional(),
    chainId: z.number().int().positive().optional(),
  })
  .strict();

function bad(error: string, status = 400) {
  return NextResponse.json({ success: false, error }, { status });
}

export async function GET(request: NextRequest) {
  const chainId = parseChainIdParam(new URL(request.url).searchParams.get('chainId'));
  if (chainId === null) return bad('chainId query parameter is required (a single positive integer within int32 range)');
  try {
    const row = await queryOne<{ chain_id: number; label: string; config: unknown; uploaded_at: string; uploaded_by: string | null }>(
      `SELECT chain_id, label, config, uploaded_at, uploaded_by FROM skynet.chain_genesis WHERE chain_id = $1`,
      [chainId]
    );
    if (!row) return NextResponse.json({ success: true, data: null });
    const derived = scheduleFromGenesis(row.config, { label: row.label, expectedChainId: chainId });
    return NextResponse.json({
      success: true,
      data: {
        chainId,
        label: row.label,
        uploadedAt: row.uploaded_at,
        uploadedBy: row.uploaded_by,
        config: row.config,
        schedule: derived.ok ? derived.schedule : null,
      },
    });
  } catch (error: any) {
    if (error?.code === '42P01') return NextResponse.json({ success: true, data: null });
    console.error('genesis GET error:', error?.message);
    return bad('Failed to load genesis', 500);
  }
}

export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const text = await request.text().catch(() => '');
  if (text.length > MAX_BODY_BYTES) return bad(`Body too large (max ${MAX_BODY_BYTES} bytes); send only the genesis "config" object`, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return bad('Body must be JSON: { "genesis": <genesis.json or its config>, "label"?: string }');
  }
  const parsed = UploadSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Validation failed', details: parsed.error.errors }, { status: 400 });
  }
  const { genesis, label, chainId: expectedChainId } = parsed.data;

  const config = extractGenesisConfig(genesis);
  const derived = scheduleFromGenesis(genesis, { label, expectedChainId });
  if (!config || !derived.ok) return bad(derived.ok ? 'not a genesis file' : derived.error);
  const chainId = derived.schedule.chainId;
  if (getNetworkSchedule(chainId)) {
    return bad(`chain ${chainId} has a built-in schedule; change lib/network-upgrades.ts instead`, 409);
  }
  if (derived.schedule.upgrades.length === 0) return bad('genesis config has no fork fields (no "<name>Block" values)');

  const meta = extractRequestMeta(request, auth);
  try {
    await query(
      `INSERT INTO skynet.chain_genesis (chain_id, label, config, uploaded_by)
       VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (chain_id) DO UPDATE
         SET label = EXCLUDED.label, config = EXCLUDED.config,
             uploaded_by = EXCLUDED.uploaded_by, uploaded_at = NOW()`,
      [chainId, derived.schedule.label, JSON.stringify(config), meta.actor]
    );
  } catch (error: any) {
    if (error?.code === '42P01') return bad('chain_genesis table missing: run migration 304', 503);
    console.error('genesis POST error:', error?.message);
    return bad('Failed to store genesis', 500);
  }
  await auditLog({
    actor: meta.actor,
    action: 'chain_genesis.upload',
    targetType: 'chain_genesis',
    targetId: String(chainId),
    metadata: { label: derived.schedule.label, forks: derived.schedule.upgrades.length },
  });
  return NextResponse.json({ success: true, data: { chainId, schedule: derived.schedule } }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;
  const chainId = parseChainIdParam(new URL(request.url).searchParams.get('chainId'));
  if (chainId === null) return bad('chainId query parameter is required');
  try {
    const res = await query(`DELETE FROM skynet.chain_genesis WHERE chain_id = $1`, [chainId]);
    const meta = extractRequestMeta(request, auth);
    await auditLog({ actor: meta.actor, action: 'chain_genesis.delete', targetType: 'chain_genesis', targetId: String(chainId) });
    return NextResponse.json({ success: true, data: { chainId, deleted: (res as any)?.rowCount ?? 0 } });
  } catch (error: any) {
    if (error?.code === '42P01') return NextResponse.json({ success: true, data: { chainId, deleted: 0 } });
    console.error('genesis DELETE error:', error?.message);
    return bad('Failed to delete genesis', 500);
  }
}
