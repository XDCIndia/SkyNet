/**
 * Beacon (CL) block size for the Blocks view (#1267).
 *
 * "Block Size" on Dora is the byte length of the SSZ-encoded signed beacon
 * block. We fetch it as octet-stream and store its length. Never estimated:
 * any failure (missed slot 404, timeout, bad URL) returns null.
 */
import { env } from '@/lib/env';
import { getChainConfig } from '@/lib/chains';

const BEACON_TIMEOUT_MS = 5000;
const MAX_SSZ_BYTES = 2_147_483_647; // INTEGER column

/** Beacon API base URL for a chain, or null when none is configured. */
export function beaconUrlForChain(chainId: number): string | null {
  const key = getChainConfig(chainId).beaconEnvKey;
  if (!key) return null;
  return (env as unknown as Record<string, string | undefined>)[key]?.trim() || null;
}

/** SSZ byte length of the signed beacon block at `slot`, or null. */
export async function fetchBeaconBlockSize(
  beaconUrl: string,
  slot: number,
  fetchImpl: typeof fetch = fetch
): Promise<number | null> {
  try {
    const res = await fetchImpl(`${beaconUrl.replace(/\/+$/, '')}/eth/v2/beacon/blocks/${slot}`, {
      headers: { Accept: 'application/octet-stream' },
      signal: AbortSignal.timeout(BEACON_TIMEOUT_MS),
    });
    if (!res.ok) return null; // 404 = missed slot
    const n = (await res.arrayBuffer()).byteLength;
    return n > 0 && n <= MAX_SSZ_BYTES ? n : null;
  } catch {
    return null;
  }
}
