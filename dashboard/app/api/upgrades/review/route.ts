import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

let cachedVersion: { version: string; timestamp: number } | null = null;
const CACHE_DURATION_MS = 5 * 60 * 1000; // 5 minutes

async function fetchLatestDockerVersion(): Promise<string | null> {
  try {
    const response = await fetch(
      'https://hub.docker.com/v2/repositories/xdcnode/xdc/tags?page_size=20&ordering=last_updated',
      { next: { revalidate: 300 } }
    );

    if (!response.ok) {
      console.error('Docker Hub API error:', response.status);
      return null;
    }

    const data = await response.json();
    const versionTag = data.results?.find((tag: any) => {
      const name = tag.name;
      return name.match(/^v?\d+\.\d+\.\d+$/);
    });

    return versionTag?.name || null;
  } catch (error) {
    console.error('Error fetching Docker Hub version:', error);
    return null;
  }
}

function normalizeVersion(version: string | null | undefined): string {
  if (!version) return '';
  // Extract semantic version from strings like "Geth/v1.13.15"
  const match = version.match(/(\d+\.\d+\.\d+)/);
  return match?.[1] ? match[1] : version.replace(/^v/, '');
}

/**
 * GET /api/upgrades/review
 * Returns fleet-wide version drift review.
 * Response: { latest, nodes[], outdatedCount }
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const now = Date.now();
    let latestVersion: string | null = null;

    if (cachedVersion && (now - cachedVersion.timestamp) < CACHE_DURATION_MS) {
      latestVersion = cachedVersion.version;
    } else {
      latestVersion = await fetchLatestDockerVersion();
      if (latestVersion) {
        cachedVersion = { version: latestVersion, timestamp: now };
      }
    }

    const nodesResult = await query(
      `SELECT id, name, role, client_version, is_active
       FROM skynet.nodes
       WHERE is_active = true
       ORDER BY name ASC`
    );

    const latestNormalized = normalizeVersion(latestVersion);

    const nodes = nodesResult.rows.map((n) => {
      const currentNormalized = normalizeVersion(n.client_version);
      const needsUpgrade =
        !!latestNormalized && !!currentNormalized && currentNormalized !== latestNormalized;

      return {
        nodeId: n.id,
        name: n.name,
        role: n.role,
        currentVersion: n.client_version,
        currentNormalized,
        needsUpgrade,
      };
    });

    const outdatedCount = nodes.filter((n) => n.needsUpgrade).length;

    return NextResponse.json({
      latest: latestVersion,
      latestNormalized,
      nodes,
      outdatedCount,
      totalCount: nodes.length,
      cached: cachedVersion?.timestamp === now ? false : true,
    });
  } catch (error: any) {
    console.error('Error reviewing upgrades:', error);
    return NextResponse.json(
      { error: 'Failed to review upgrades', detail: error.message },
      { status: 500 }
    );
  }
}
