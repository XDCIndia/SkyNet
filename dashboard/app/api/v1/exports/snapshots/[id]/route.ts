/**
 * GET /api/v1/exports/snapshots/:id
 *
 * Download one generated bulk export (#697). Public (same precedent as
 * /api/v1/status): serves the CSV file recorded in skynet.export_snapshots
 * as an attachment, with its SHA-256 in a header for integrity checks. The
 * on-disk path is resolved inside EXPORTS_DIR with a traversal guard and
 * never appears in the response.
 */

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs/promises';
import path from 'path';
import { withErrorHandling } from '@/lib/errors';
import { getSnapshot, resolveSnapshotPath, snapshotFileName } from '@/lib/historical-exports';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

async function getHandler(request: NextRequest, { params }: RouteContext) {
  const { id } = await params;

  let snapshot;
  try {
    snapshot = await getSnapshot(id);
  } catch {
    return NextResponse.json(
      { success: false, error: 'Historical exports are unavailable', code: 'STORAGE_UNAVAILABLE' },
      { status: 503 }
    );
  }
  if (!snapshot || snapshot.storage !== 'local') {
    return NextResponse.json(
      { success: false, error: 'Snapshot not found', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  // Guard: only ever serve files inside EXPORTS_DIR.
  const filePath = resolveSnapshotPath(path.basename(snapshot.path));

  let body: Buffer;
  try {
    body = await fs.readFile(filePath);
  } catch {
    return NextResponse.json(
      { success: false, error: 'Snapshot file is missing', code: 'FILE_MISSING' },
      { status: 410 }
    );
  }

  const fileName = snapshotFileName(snapshot.dataset, snapshot.snapshotDate, snapshot.format);
  return new NextResponse(new Uint8Array(body), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${fileName}"`,
      'x-content-sha256': snapshot.sha256,
      'cache-control': 'public, max-age=300',
    },
  });
}

// Next route type validation rejects the wrapper's optional second argument
// on dynamic routes — export exact-signature delegates instead (#658).
const wrappedGet = withErrorHandling(getHandler);
export const GET = (request: NextRequest, context: RouteContext) => wrappedGet(request, context);
