/**
 * Treasury Watch — Issue #758
 *
 * GET /api/v1/treasury → treasury panel data: every watched wallet with its
 * latest observed balance and Safe config summary (owners, threshold,
 * modules, guard) plus drift/outflow bookkeeping, as recorded by the
 * TreasuryWatchPoller in skynet.treasury_wallets (migration 163). Dashboard
 * read requests are served without an API key, like /api/v1/snapshots.
 */

import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { TREASURY_WALLET_COLUMNS, rowToWallet } from '@/lib/treasury-watch';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    let storageReady = true;
    let rows: any[] = [];
    try {
      rows = await queryAll(
        `SELECT ${TREASURY_WALLET_COLUMNS} FROM skynet.treasury_wallets ORDER BY label`
      );
    } catch (err: any) {
      if (err?.message?.includes('does not exist')) {
        // Migration 163 not applied yet — the panel renders a setup hint.
        storageReady = false;
      } else {
        throw err;
      }
    }

    const wallets = rows.map((r) => {
      const w = rowToWallet(r);
      return {
        id: w.id,
        address: w.address,
        label: w.label,
        chainId: w.chainId,
        walletType: w.walletType,
        severity: w.severity,
        isActive: w.isActive,
        outflowThresholdWei: w.outflowThresholdWei,
        balanceWei: w.lastBalanceWei,
        balanceAt: w.lastBalanceAt,
        config:
          w.walletType === 'safe'
            ? {
                owners: w.owners,
                threshold: w.threshold,
                modules: w.modules,
                guard: w.guard,
              }
            : null,
        lastConfigChangeAt: w.lastConfigChangeAt,
        lastError: w.lastError,
        consecutiveFailures: w.consecutiveFailures,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        wallets,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching treasury watch state:', error);
    return NextResponse.json(
      { error: 'Failed to fetch treasury watch state', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
