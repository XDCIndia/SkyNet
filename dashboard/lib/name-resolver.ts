import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { getEntityLabel } from '@/lib/entity-labels';

export type ResolvedName = {
  address: string;
  name: string | null;
  source: 'registry' | 'static' | 'onchain' | null;
};

const CACHE_TTL_MS = Number.parseInt(process.env.NAME_RESOLVER_TTL_MS || '3600000', 10);

type CacheEntry = { value: ResolvedName; expiresAt: number };
const cache = new Map<string, CacheEntry>();

let staticMap: Record<string, string> | null = null;
let staticLoadedAt = 0;
const STATIC_RELOAD_MS = 60_000;

/** Resolve the config file path robustly across dev, standalone, and Docker. */
function resolveConfigPath(): string {
  // Candidate paths tried in order; first that exists wins.
  const candidates: string[] = [];

  // 1. Relative to this source file (works in dev and standalone Next.js builds
  //    where __dirname / import.meta.url is stable regardless of cwd).
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirnameESM = path.dirname(__filename);
    candidates.push(path.resolve(__dirnameESM, '../../config/known-addresses.json'));
  } catch {
    // import.meta.url not available (CJS context) — skip
  }

  // 2. Relative to process.cwd() — works in local dev when cwd is dashboard/
  candidates.push(path.resolve(process.cwd(), 'config', 'known-addresses.json'));

  // 3. Explicit env override
  if (process.env.KNOWN_ADDRESSES_PATH) {
    candidates.unshift(process.env.KNOWN_ADDRESSES_PATH);
  }

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  // Nothing found — return the cwd-relative path and let the caller handle the ENOENT
  console.warn(
    '[name-resolver] known-addresses.json not found in any candidate path:',
    candidates,
  );
  // candidates always has at least one entry (the cwd-relative fallback added above)
  return candidates[candidates.length - 1] as string;
}

function loadStaticMap(): Record<string, string> {
  const now = Date.now();
  if (staticMap && now - staticLoadedAt < STATIC_RELOAD_MS) return staticMap;

  const configPath = resolveConfigPath();
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    const out: Record<string, string> = {};
    for (const [addr, name] of Object.entries(parsed.addresses || {})) {
      if (typeof name === 'string' && name.trim()) {
        out[normalizeAddress(addr)] = name.trim();
      }
    }
    staticMap = out;
    staticLoadedAt = now;
    return out;
  } catch (err) {
    console.warn(`[name-resolver] Failed to load ${configPath}:`, (err as { code?: string }).code ?? err);
    staticMap = {};
    staticLoadedAt = now;
    return staticMap;
  }
}

export function normalizeAddress(input: string | null | undefined): string {
  if (!input) return '';
  const trimmed = input.trim().toLowerCase();
  if (trimmed.startsWith('xdc')) return '0x' + trimmed.slice(3);
  if (trimmed.startsWith('0x')) return trimmed;
  return '0x' + trimmed;
}

export async function resolveName(addressInput: string, _network?: string | null): Promise<ResolvedName> {
  const address = normalizeAddress(addressInput);
  if (!/^0x[0-9a-f]{40}$/.test(address)) {
    return { address: addressInput, name: null, source: null };
  }

  const cached = cache.get(address);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  // Curated entity label registry (#726) takes precedence over the legacy
  // static map — its labels are per-address and carry category metadata.
  const entityHit = getEntityLabel(address);
  if (entityHit) {
    const value: ResolvedName = { address, name: entityHit.label, source: 'registry' };
    cache.set(address, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
  }

  const map = loadStaticMap();
  const staticHit = map[address];
  if (staticHit) {
    const value: ResolvedName = { address, name: staticHit, source: 'static' };
    cache.set(address, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
  }

  // Phase 2 hook: on-chain XDC Domains reverse-resolver goes here.

  // Intentionally do NOT cache negative results — misses are just a map lookup
  // after loadStaticMap() and the 60 s file-reload window is far shorter than
  // CACHE_TTL_MS (1 h).  Caching nulls here would prevent newly-added entries
  // from appearing for up to an hour (issue #277).
  return { address, name: null, source: null };
}

export async function resolveNames(addresses: string[], network?: string | null): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  await Promise.all(
    addresses.map(async (a) => {
      const r = await resolveName(a, network);
      out.set(normalizeAddress(a), r.name);
    }),
  );
  return out;
}

export function clearNameCache(): void {
  cache.clear();
  staticMap = null;
  staticLoadedAt = 0;
}
