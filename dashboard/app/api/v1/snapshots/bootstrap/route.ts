/**
 * Snapshot Bootstrap Bundle — Issue #735
 *
 * GET /api/v1/snapshots/bootstrap?network=mainnet&format=json
 * GET /api/v1/snapshots/bootstrap?network=apothem&format=script
 *
 * Returns a bootstrap bundle for fast-syncing a new node from an official
 * snapshot: download URL, freshness state recorded by the SnapshotWatchdog
 * (#728), human-readable steps, and a ready-to-run shell script. With
 * `format=script` the script itself is returned as a downloadable
 * text/x-sh attachment. Public for dashboard read requests, like
 * /api/v1/snapshots — node setup must not require an API key.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getSnapshotEndpoints, getSnapshotStates } from '@/lib/snapshot-watchdog';
import { buildBootstrapBundle, resolveSnapshotEndpoint } from '@/lib/snapshot-bootstrap';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const network = searchParams.get('network') ?? 'mainnet';
    const format = searchParams.get('format') ?? 'json';

    if (format !== 'json' && format !== 'script') {
      return NextResponse.json(
        { error: "Invalid format — expected 'json' or 'script'", code: 'VALIDATION_ERROR' },
        { status: 400 }
      );
    }

    const endpoint = resolveSnapshotEndpoint(network);
    if (!endpoint) {
      return NextResponse.json(
        {
          error: `Unknown network '${network}'`,
          code: 'VALIDATION_ERROR',
          availableNetworks: getSnapshotEndpoints().map((ep) => ep.name),
        },
        { status: 400 }
      );
    }

    const { rows } = await getSnapshotStates();
    const row = rows.find((r) => r.endpoint === endpoint.name) ?? null;
    const bundle = buildBootstrapBundle({ endpoint, row });

    if (format === 'script') {
      return new NextResponse(bundle.script, {
        status: 200,
        headers: {
          'Content-Type': 'text/x-sh; charset=utf-8',
          'Content-Disposition': `attachment; filename="xdc-${endpoint.name}-bootstrap.sh"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    return NextResponse.json({ success: true, data: bundle });
  } catch (error: any) {
    console.error('Error building snapshot bootstrap bundle:', error);
    return NextResponse.json(
      { error: 'Failed to build snapshot bootstrap bundle', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
