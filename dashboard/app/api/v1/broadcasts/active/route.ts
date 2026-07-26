import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import type { ActiveBroadcast } from '@/lib/broadcasts';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/broadcasts/active
 * Public, unauthenticated: returns broadcasts inside their visibility window
 * (starts_at <= now < ends_at, null ends_at = no expiry), highest severity
 * first. Polled by the dashboard banner every 60s (#499). Rows are
 * admin-authored and shown on every page anyway, so there is nothing
 * sensitive to gate. The 30s shared cache keeps polling cheap.
 */
export async function GET() {
  try {
    const result = await query(
      `SELECT id, title, body, severity, link, starts_at, ends_at
       FROM skynet.broadcasts
       WHERE starts_at <= NOW()
         AND (ends_at IS NULL OR ends_at > NOW())
       ORDER BY CASE severity
                  WHEN 'critical' THEN 0
                  WHEN 'warning' THEN 1
                  ELSE 2
                END,
                created_at DESC
       LIMIT 5`
    );

    const broadcasts: ActiveBroadcast[] = result.rows;

    return NextResponse.json(
      { success: true, data: broadcasts },
      { headers: { 'Cache-Control': 'public, max-age=30' } }
    );
  } catch (error: any) {
    if (error?.code === '42P01') {
      return NextResponse.json(
        { success: false, error: 'broadcasts table missing — run migration 118' },
        { status: 503 }
      );
    }
    console.error('List active broadcasts error:', error?.message);
    // Degrade gracefully: the banner treats this as "no broadcasts" rather
    // than surfacing an error on every dashboard page.
    return NextResponse.json(
      { success: false, error: 'Failed to load broadcasts', data: [] },
      { status: 500 }
    );
  }
}
