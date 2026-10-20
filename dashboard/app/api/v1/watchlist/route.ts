/**
 * Masternode address watchlist — Issue #1159
 *
 * GET    /api/v1/watchlist?operator=<slug>            list the operator's watched addresses
 * POST   /api/v1/watchlist                            { operator, address, onPenalty?, onResign?,
 *                                                      onRewardShortfall?, onMissedSeal? }
 * DELETE /api/v1/watchlist?operator=<slug>&address=   stop watching an address
 *
 * An address needs no registered node. Events for watched addresses are sent by
 * the default-OFF WatchlistAlerts job (JOB_WATCHLIST_ALERTS_ENABLED). Reads need
 * a valid API key; writes also need the admin permission.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { WatchlistAddSchema, WatchlistKeySchema, normalizeWatchAddress } from '@/lib/validation';
import { addWatch, listWatchlist, operatorIdBySlug, removeWatch } from '@/lib/db/queries/watchlist';

export const dynamic = 'force-dynamic';

const exec = (sql: string, params?: any[]) => query(sql, params);

const fail = (error: string, status: number, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ success: false, error, ...extra }, { status });

function toDto(r: any) {
  return {
    address: r.address,
    onPenalty: r.on_penalty,
    onResign: r.on_resign,
    onRewardShortfall: r.on_reward_shortfall,
    onMissedSeal: r.on_missed_seal,
    createdAt: r.created_at,
  };
}

function handleDbError(err: any, what: string): NextResponse {
  if (err?.code === '42P01') {
    return fail('Watchlist unavailable: migration 262 not applied yet', 503, { persisted: false });
  }
  logger.error(`[Watchlist] ${what}`, { error: err instanceof Error ? err.message : String(err) });
  return fail(`Failed to ${what}`, 500);
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);

  const operator = new URL(request.url).searchParams.get('operator') ?? '';
  if (!operator) return fail('operator is required', 400);

  try {
    const operatorId = await operatorIdBySlug(exec, operator);
    if (operatorId == null) return fail(`Operator ${operator} not found`, 404);
    const res = await listWatchlist(exec, operatorId);
    return NextResponse.json({
      success: true,
      data: { operator, watchlist: res.rows.map(toDto) },
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return handleDbError(err, 'list watchlist');
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return fail('Invalid JSON body', 400);
  }
  const parsed = WatchlistAddSchema.safeParse(raw);
  if (!parsed.success) {
    return fail('Validation failed', 400, { details: parsed.error.errors });
  }
  const { operator, address, ...toggles } = parsed.data;

  try {
    const operatorId = await operatorIdBySlug(exec, operator);
    if (operatorId == null) return fail(`Operator ${operator} not found`, 404);
    const row = await addWatch(exec, operatorId, normalizeWatchAddress(address), toggles);
    if (!row) return fail('Address is already on this operator\'s watchlist', 409);
    return NextResponse.json({ success: true, data: { entry: toDto(row) } }, { status: 201 });
  } catch (err) {
    return handleDbError(err, 'add watchlist entry');
  }
}

export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const sp = new URL(request.url).searchParams;
  const parsed = WatchlistKeySchema.safeParse({
    operator: sp.get('operator') ?? '',
    address: sp.get('address') ?? '',
  });
  if (!parsed.success) {
    return fail('Validation failed', 400, { details: parsed.error.errors });
  }

  try {
    const operatorId = await operatorIdBySlug(exec, parsed.data.operator);
    if (operatorId == null) return fail(`Operator ${parsed.data.operator} not found`, 404);
    const removed = await removeWatch(exec, operatorId, normalizeWatchAddress(parsed.data.address));
    if (!removed) return fail('Address is not on this operator\'s watchlist', 404);
    return NextResponse.json({ success: true, data: { removed: true } });
  } catch (err) {
    return handleDbError(err, 'remove watchlist entry');
  }
}
