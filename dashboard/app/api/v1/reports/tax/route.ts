import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission } from '@/lib/auth';
import { getTaxReportRows } from '@/lib/masternode-rewards';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/reports/tax
 * Operator-authenticated CSV export of on-chain reward samples for tax reporting.
 *
 * Body: { address: "0x…" | "xdc…", year?: number }
 * Returns: text/csv download.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await authenticateRequest(req);
    if (!auth.valid || !hasPermission(auth, '*')) {
      return NextResponse.json(
        { success: false, error: 'Operator API key required.' },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const address = typeof body.address === 'string' ? body.address : '';
    const year = typeof body.year === 'number' ? body.year : new Date().getFullYear();

    if (!address) {
      return NextResponse.json(
        { success: false, error: 'address is required.' },
        { status: 400 }
      );
    }

    const report = await getTaxReportRows(address, year);

    if (!report) {
      return NextResponse.json(
        { success: false, error: 'Invalid validator address format.' },
        { status: 400 }
      );
    }

    const csv = report.rows
      .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n');

    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${report.filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    console.error('Tax report error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
