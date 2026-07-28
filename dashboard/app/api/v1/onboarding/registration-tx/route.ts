import { NextRequest, NextResponse } from 'next/server';
import { buildRegistrationTx } from '@/lib/onboarding-tx';

/**
 * POST /api/v1/onboarding/registration-tx
 * Issue #475 — build unsigned `propose(address)` calldata for the XDC
 * governance contract. Read-only construction; signing happens externally
 * in the operator's own wallet. SkyNet never takes custody of keys.
 *
 * Body: { candidate: "0x…" | "xdc…", network?: "mainnet" | "apothem" }
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const candidate = typeof body.candidate === 'string' ? body.candidate : '';
    const network = body.network === 'apothem' ? 'apothem' : 'mainnet';

    if (!candidate) {
      return NextResponse.json(
        { success: false, error: 'candidate is required.' },
        { status: 400 }
      );
    }

    const tx = buildRegistrationTx(candidate, network);
    if (!tx) {
      return NextResponse.json(
        { success: false, error: 'Invalid candidate address format.' },
        { status: 400 }
      );
    }

    return NextResponse.json({ success: true, data: tx });
  } catch (error) {
    console.error('Registration tx build error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
