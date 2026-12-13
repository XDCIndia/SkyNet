/**
 * GET/POST /api/v1/alerts/[id]/simulations — tx impact previews (#688).
 *
 * Simulations live in skynet.alert_tx_simulations (migration 188) and are
 * produced by lib/tx-simulation.ts: the flagged transaction is replayed
 * against parent-block state (debug_traceCall prestate diff when the node
 * supports it, eth_call otherwise) and the balance/state-diff preview is
 * attached to the alert payload. One simulation is auto-generated when a
 * transaction-bearing security alert (contract_event) fires; this route
 * lists them and allows manual (re-)runs — e.g. after state became
 * available, or for alerts whose tx hash is recovered from the message.
 *
 * GET  — list simulations for an alert, newest first. Auth required.
 * POST — run a fresh simulation now. Body (all fields optional):
 *        { txHash?, chainId? }. When txHash is omitted it is extracted from
 *        the alert message; when chainId is omitted the default chain is
 *        used. Failed/unavailable simulations return 200 with the persisted
 *        status row — degradation is a status, not an error.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { query } from '@/lib/db';
import {
  extractTxHash,
  listAlertTxSimulations,
  simulateAndPersistAlertTx,
  TX_HASH_RE,
} from '@/lib/tx-simulation';

const SimulatePostSchema = z.object({
  txHash: z.string().regex(TX_HASH_RE).optional(),
  chainId: z.number().int().positive().optional(),
});

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const alertId = parseInt((await params).id, 10);
  if (isNaN(alertId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid alert ID' },
      { status: 400 }
    );
  }

  try {
    const simulations = await listAlertTxSimulations(alertId);
    return NextResponse.json({
      success: true,
      alertId,
      simulations,
      count: simulations.length,
    });
  } catch (error: any) {
    console.error('Error fetching alert tx simulations:', error);
    return NextResponse.json(
      { success: false, error: error?.message ?? 'Unknown error' },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const alertId = parseInt((await params).id, 10);
  if (isNaN(alertId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid alert ID' },
      { status: 400 }
    );
  }

  let body: z.infer<typeof SimulatePostSchema> = {};
  try {
    // Body is optional — all fields have defaults. Parse leniently.
    const raw = await request.text();
    if (raw) {
      const parsed = SimulatePostSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        return NextResponse.json(
          { success: false, error: 'Validation failed', details: parsed.error.errors },
          { status: 400 }
        );
      }
      body = parsed.data;
    }
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  try {
    // Without an explicit hash, recover the flagged transaction from the
    // alert message (fireContractEventAlert renders "tx 0x…" into it).
    let txHash = body.txHash ?? null;
    if (!txHash) {
      const alert = await query<{ message: string | null }>(
        `SELECT message FROM skynet.alerts WHERE id = $1`,
        [alertId],
      );
      if (!alert.rows[0]) {
        return NextResponse.json(
          { success: false, error: `alert ${alertId} not found` },
          { status: 404 }
        );
      }
      txHash = extractTxHash(alert.rows[0].message);
    }
    if (!txHash) {
      return NextResponse.json(
        { success: false, error: 'no transaction hash available for this alert' },
        { status: 400 }
      );
    }

    const simulation = await simulateAndPersistAlertTx(alertId, txHash, {
      chainId: body.chainId,
      triggeredBy: 'manual',
    });
    return NextResponse.json({ success: true, simulation });
  } catch (error: any) {
    const msg: string = error?.message ?? 'Unknown error';
    if (msg.includes('not found')) {
      return NextResponse.json({ success: false, error: msg }, { status: 404 });
    }
    console.error('Error running alert tx simulation:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
