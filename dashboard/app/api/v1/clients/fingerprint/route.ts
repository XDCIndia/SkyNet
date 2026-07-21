import { NextResponse } from 'next/server';
import { getClientFingerprint } from '@/services/client-fingerprint';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/clients/fingerprint
 * Cross-client consensus comparison for operators: per-client block, hash at
 * confirmation depth, latency, peers, version, plus agreement status and
 * recent divergence incidents.
 */
export async function GET() {
  try {
    const state = await getClientFingerprint();

    return NextResponse.json(
      { success: true, data: state },
      { headers: { 'Cache-Control': 'public, s-maxage=10, stale-while-revalidate=10' } }
    );
  } catch (error) {
    console.error('Fingerprint error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
