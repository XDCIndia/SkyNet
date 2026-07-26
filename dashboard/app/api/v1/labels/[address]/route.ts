import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { getEntityLabel, getRegistryMeta } from '@/lib/entity-labels';

const ADDRESS_RE = /^(0x[0-9a-fA-F]{40}|xdc[0-9a-fA-F]{40})$/;

/**
 * GET /api/v1/labels/[address]
 *
 * Single-address label lookup from the curated entity label registry
 * (issue #726). Accepts both 0x- and xdc-prefixed addresses
 * (case-insensitive). Returns `label: null` with 200 when the address is
 * valid but not curated — an unknown address is not an error.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    const { address } = await params;

    if (!address || !ADDRESS_RE.test(address)) {
      return NextResponse.json(
        {
          success: false,
          error: 'Invalid address — expected 0x- or xdc-prefixed 20-byte hex address',
        },
        { status: 400 },
      );
    }

    const label = getEntityLabel(address);
    const meta = getRegistryMeta();

    return NextResponse.json(
      {
        success: true,
        version: meta.version,
        label,
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'public, s-maxage=60' },
      },
    );
  } catch (error: any) {
    console.error('Error resolving entity label:', error);
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to resolve entity label',
        message: error.message,
      },
      { status: 500 },
    );
  }
}
