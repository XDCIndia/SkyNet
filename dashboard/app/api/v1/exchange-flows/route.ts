/**
 * Exchange Flows — Issue #676
 *
 * GET /api/v1/exchange-flows → exchange reserve / whale-flow / dormancy
 * panel data: every watched exchange wallet with its latest observed
 * balance and recent reserve snapshots, the latest whale-flow events, and
 * every dormancy watch with its last-activity bookkeeping, as recorded by
 * the ExchangeFlowsPoller in the migration-204 tables. Dashboard read
 * requests are served without an API key, like /api/v1/treasury.
 */

import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  EXCHANGE_WALLET_COLUMNS,
  DORMANCY_WATCH_COLUMNS,
  rowToExchangeWallet,
  rowToDormancyWatch,
} from '@/lib/exchange-flows';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    let storageReady = true;
    let walletRows: any[] = [];
    let snapshotRows: any[] = [];
    let flowRows: any[] = [];
    let dormancyRows: any[] = [];
    try {
      walletRows = await queryAll(
        `SELECT ${EXCHANGE_WALLET_COLUMNS} FROM skynet.exchange_wallets ORDER BY exchange, label`
      );
      // The last 24 h of snapshots per wallet feeds the reserve sparklines.
      snapshotRows = await queryAll(
        `SELECT wallet_id, balance_wei, block_number, taken_at
           FROM skynet.exchange_reserve_snapshots
          WHERE taken_at > NOW() - INTERVAL '24 hours'
          ORDER BY taken_at DESC
          LIMIT 2000`
      );
      flowRows = await queryAll(
        `SELECT id, chain_id, tx_hash, block_number, from_address, to_address,
                amount_wei, flow_type, exchange_wallet_id, detected_at
           FROM skynet.whale_flow_events
          ORDER BY detected_at DESC
          LIMIT 100`
      );
      dormancyRows = await queryAll(
        `SELECT ${DORMANCY_WATCH_COLUMNS} FROM skynet.dormancy_watches ORDER BY label`
      );
    } catch (err: any) {
      if (err?.message?.includes('does not exist')) {
        // Migration 204 not applied yet — the panel renders a setup hint.
        storageReady = false;
      } else {
        throw err;
      }
    }

    const snapshotsByWallet = new Map<number, any[]>();
    for (const s of snapshotRows) {
      const walletId = Number(s.wallet_id);
      const list = snapshotsByWallet.get(walletId) ?? [];
      if (list.length < 200) {
        list.push({
          balanceWei: String(s.balance_wei),
          blockNumber: s.block_number != null ? Number(s.block_number) : null,
          takenAt: s.taken_at,
        });
        snapshotsByWallet.set(walletId, list);
      }
    }

    const exchanges = walletRows.map((r) => {
      const w = rowToExchangeWallet(r);
      return {
        id: w.id,
        address: w.address,
        label: w.label,
        exchange: w.exchange,
        chainId: w.chainId,
        severity: w.severity,
        isActive: w.isActive,
        reserveDropThresholdPct: w.reserveDropThresholdPct,
        whaleThresholdWei: w.whaleThresholdWei,
        balanceWei: w.lastBalanceWei,
        balanceAt: w.lastBalanceAt,
        lastCheckedBlock: w.lastCheckedBlock,
        lastError: w.lastError,
        consecutiveFailures: w.consecutiveFailures,
        snapshots: snapshotsByWallet.get(w.id) ?? [],
      };
    });

    const dormancy = dormancyRows.map((r) => {
      const w = rowToDormancyWatch(r);
      return {
        id: w.id,
        address: w.address,
        label: w.label,
        chainId: w.chainId,
        dormantAfterDays: w.dormantAfterDays,
        minAmountWei: w.minAmountWei,
        severity: w.severity,
        isActive: w.isActive,
        lastActiveBlock: w.lastActiveBlock,
        lastActiveAt: w.lastActiveAt,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        exchanges,
        whaleFlows: flowRows,
        dormancy,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'failed to load exchange flows' },
      { status: 500 }
    );
  }
}
