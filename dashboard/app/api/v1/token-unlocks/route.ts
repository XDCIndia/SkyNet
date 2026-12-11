/**
 * Token Unlocks — Issue #689
 *
 * GET /api/v1/token-unlocks → dashboard timeline data: every active vesting
 * schedule from skynet.token_vesting_schedules (migration 193) with its
 * computed unlocked/locked progress, the merged unlock-event timeline (TGE,
 * cliff and vest events, ascending), and per-token totals. All amounts are
 * raw smallest units as decimal strings; the UI formats them with each
 * schedule's `decimals`. Dashboard read requests are served without an API
 * key, like /api/v1/snapshots and /api/v1/treasury.
 */

import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  TOKEN_VESTING_COLUMNS,
  rowToSchedule,
  buildTimeline,
  unlockedAmountAt,
  summarizeByToken,
} from '@/lib/token-unlocks';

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
        `SELECT ${TOKEN_VESTING_COLUMNS} FROM skynet.token_vesting_schedules WHERE is_active ORDER BY start_at, id LIMIT 500`
      );
    } catch (err: any) {
      if (err?.message?.includes('does not exist')) {
        // Migration 187 not applied yet — the panel renders a setup hint.
        storageReady = false;
      } else {
        throw err;
      }
    }

    const nowMs = Date.now();
    const schedules = rows.map(rowToSchedule);
    const timeline = buildTimeline(schedules).map((event) => ({
      ...event,
      past: Date.parse(event.unlockAt) <= nowMs,
    }));

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        schedules: schedules.map((s) => {
          const unlocked = unlockedAmountAt(s, nowMs);
          const total = BigInt(s.totalAmount || '0');
          return {
            id: s.id,
            tokenSymbol: s.tokenSymbol,
            label: s.label,
            chainId: s.chainId,
            decimals: s.decimals,
            totalAmount: s.totalAmount,
            tgeAmount: s.tgeAmount,
            startAt: s.startAt,
            cliffAt: s.cliffAt,
            endAt: s.endAt,
            interval: s.interval,
            notes: s.notes,
            unlockedAmount: unlocked,
            lockedAmount: (total - BigInt(unlocked)).toString(10),
          };
        }),
        timeline,
        summary: summarizeByToken(schedules, nowMs),
        timestamp: new Date(nowMs).toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching token unlock state:', error);
    return NextResponse.json(
      { error: 'Failed to fetch token unlock state', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
