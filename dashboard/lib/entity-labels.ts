import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

/**
 * Local copy of name-resolver's normalizeAddress — kept separate on purpose:
 * name-resolver imports this module (registry labels take precedence over the
 * legacy static map), so importing back would create a module cycle.
 */
function normalizeAddress(input: string | null | undefined): string {
  if (!input) return '';
  const trimmed = input.trim().toLowerCase();
  if (trimmed.startsWith('xdc')) return '0x' + trimmed.slice(3);
  if (trimmed.startsWith('0x')) return trimmed;
  return '0x' + trimmed;
}

/**
 * Curated entity label registry for XDC addresses (issue #726).
 *
 * Backed by `config/entity-labels.json` — a versioned, curated registry of
 * known addresses (masternode operators, foundation, exchanges, bridges,
 * system addresses, contracts). The file is re-read every 60 s so curation
 * updates go live without a redeploy; bump `version` in the file on every
 * curation change.
 */

export type EntityLabel = {
  address: string;
  label: string;
  category: string;
  entity?: string;
  status?: string;
  source?: string;
};

export type RegistryMeta = {
  version: string;
  updatedAt: string | null;
  categories: Record<string, string>;
  count: number;
};

type RegistryFile = {
  version?: string;
  updatedAt?: string;
  categories?: Record<string, string>;
  entries?: Record<
    string,
    { label?: string; category?: string; entity?: string; status?: string; source?: string }
  >;
};

const RELOAD_MS = 60_000;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

let registry: Map<string, EntityLabel> | null = null;
let meta: RegistryMeta | null = null;
let loadedAt = 0;

/** Resolve the registry file path robustly across dev, standalone, and Docker. */
function resolveRegistryPath(): string {
  // Explicit env override wins.
  if (process.env.ENTITY_LABELS_PATH) {
    return process.env.ENTITY_LABELS_PATH;
  }

  const candidates: string[] = [];

  // 1. Relative to this source file (dev and standalone Next.js builds).
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirnameESM = path.dirname(__filename);
    candidates.push(path.resolve(__dirnameESM, '../../config/entity-labels.json'));
  } catch {
    // import.meta.url not available (CJS context) — skip
  }

  // 2. Relative to process.cwd() — local dev when cwd is dashboard/
  candidates.push(path.resolve(process.cwd(), 'config', 'entity-labels.json'));

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  console.warn('[entity-labels] entity-labels.json not found in any candidate path:', candidates);
  // candidates always has at least one entry (the cwd-relative fallback added above)
  return candidates[candidates.length - 1] as string;
}

function loadRegistry(): Map<string, EntityLabel> {
  const now = Date.now();
  if (registry && meta && now - loadedAt < RELOAD_MS) return registry;

  const registryPath = resolveRegistryPath();
  try {
    const raw = fs.readFileSync(registryPath, 'utf8');
    const parsed: RegistryFile = JSON.parse(raw);

    const out = new Map<string, EntityLabel>();
    for (const [addr, entry] of Object.entries(parsed.entries || {})) {
      if (!entry || typeof entry.label !== 'string' || !entry.label.trim()) continue;
      if (typeof entry.category !== 'string' || !entry.category.trim()) continue;
      const address = normalizeAddress(addr);
      if (!ADDRESS_RE.test(address)) continue;
      out.set(address, {
        address,
        label: entry.label.trim(),
        category: entry.category.trim(),
        ...(entry.entity ? { entity: entry.entity } : {}),
        ...(entry.status ? { status: entry.status } : {}),
        ...(entry.source ? { source: entry.source } : {}),
      });
    }

    registry = out;
    meta = {
      version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      categories: parsed.categories ?? {},
      count: out.size,
    };
    loadedAt = now;
    return out;
  } catch (err) {
    console.warn(
      `[entity-labels] Failed to load ${registryPath}:`,
      (err as { code?: string }).code ?? err,
    );
    registry = new Map();
    meta = { version: 'unknown', updatedAt: null, categories: {}, count: 0 };
    loadedAt = now;
    return registry;
  }
}

/** Registry metadata: version, curation timestamp, category taxonomy, size. */
export function getRegistryMeta(): RegistryMeta {
  loadRegistry();
  // loadRegistry always (re)populates meta
  return meta as RegistryMeta;
}

/** Look up the curated label for a single address (xdc… or 0x… input). */
export function getEntityLabel(addressInput: string): EntityLabel | null {
  const address = normalizeAddress(addressInput);
  if (!ADDRESS_RE.test(address)) return null;
  return loadRegistry().get(address) ?? null;
}

/** Batch lookup — returns a Map keyed by normalized address. */
export function getEntityLabels(addresses: string[]): Map<string, EntityLabel> {
  const out = new Map<string, EntityLabel>();
  const map = loadRegistry();
  for (const a of addresses) {
    const address = normalizeAddress(a);
    const hit = map.get(address);
    if (hit) out.set(address, hit);
  }
  return out;
}

export type ListLabelsOptions = {
  category?: string | null;
  q?: string | null;
  limit?: number;
  offset?: number;
};

/** List registry entries with optional category filter, substring search, and pagination. */
export function listEntityLabels(options: ListLabelsOptions = {}): {
  labels: EntityLabel[];
  total: number;
} {
  const { category, q, limit = 100, offset = 0 } = options;
  let all = Array.from(loadRegistry().values());

  if (category) {
    all = all.filter((l) => l.category === category);
  }
  if (q) {
    const needle = q.toLowerCase();
    all = all.filter(
      (l) =>
        l.label.toLowerCase().includes(needle) ||
        l.address.includes(needle) ||
        (l.entity ?? '').toLowerCase().includes(needle),
    );
  }

  all.sort((a, b) => a.address.localeCompare(b.address));
  const total = all.length;
  return { labels: all.slice(offset, offset + limit), total };
}

/** Test hook — drop the cached registry so the next call re-reads the file. */
export function clearEntityLabelCache(): void {
  registry = null;
  meta = null;
  loadedAt = 0;
}
