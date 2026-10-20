// Per-key signing state lookup for #1152, cached 30 s (heartbeat is the hottest write path).
import { getPool } from '@/lib/db';
import { hashApiKey } from '@/lib/api-keys';

const SIG_TTL_MS = 30_000;
const sigCache = new Map<string, { at: number; secret: string | null; required: boolean }>();

export function resetSigningCache(): void {
  sigCache.clear();
}

export async function getSigningState(token: string) {
  const key = hashApiKey(token);
  const hit = sigCache.get(key);
  if (hit && Date.now() - hit.at < SIG_TTL_MS) return hit;
  let state = { at: Date.now(), secret: null as string | null, required: false };
  try {
    const r = await getPool().query(
      'SELECT signing_secret, require_signature FROM skynet.api_keys WHERE is_active = true AND key_hash = $1 LIMIT 1',
      [key],
    );
    if (r.rows[0]) state = { at: state.at, secret: r.rows[0].signing_secret ?? null, required: Boolean(r.rows[0].require_signature) };
  } catch {
    // ponytail: columns missing (pre-migration 251) or DB blip -> bearer-only; never black out fleet ingest.
  }
  sigCache.set(key, state);
  return state;
}

