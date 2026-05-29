import * as fs from 'fs';
import * as path from 'path';

export type ResolvedName = {
  address: string;
  name: string | null;
  source: 'static' | 'onchain' | null;
};

const CACHE_TTL_MS = Number.parseInt(process.env.NAME_RESOLVER_TTL_MS || '3600000', 10);

type CacheEntry = { value: ResolvedName; expiresAt: number };
const cache = new Map<string, CacheEntry>();

let staticMap: Record<string, string> | null = null;
let staticLoadedAt = 0;
const STATIC_RELOAD_MS = 60_000;

function loadStaticMap(): Record<string, string> {
  const now = Date.now();
  if (staticMap && now - staticLoadedAt < STATIC_RELOAD_MS) return staticMap;

  const configPath = path.join(process.cwd(), 'config', 'known-addresses.json');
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
  } catch {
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

  const map = loadStaticMap();
  const staticHit = map[address];
  if (staticHit) {
    const value: ResolvedName = { address, name: staticHit, source: 'static' };
    cache.set(address, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
  }

  // Phase 2 hook: on-chain XDC Domains reverse-resolver goes here.

  const value: ResolvedName = { address, name: null, source: null };
  cache.set(address, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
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
