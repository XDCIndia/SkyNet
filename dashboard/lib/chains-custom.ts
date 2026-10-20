/**
 * Server-only loader for operator-supplied chains (#1136).
 *
 * Reads the JSON file named by CUSTOM_CHAINS_FILE (default: config/chains.json
 * when present), validates it with zod and merges it into the registry via
 * registerCustomChains(). chains.ts itself stays dependency-free for client
 * code; only server startup (instrumentation.ts) imports this module.
 *
 * File shape: { "chains": [ { chainId, network, name, epochLength, quorum,
 * masternodeCount, rpcEnvKey?, explorerBaseUrl?, symbol? } ] }
 * Rules: unique chainId, never a built-in chainId/network, always unverified.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import { registerCustomChains, hasRegistryEntry, listChains, type ChainConfig } from '@/lib/chains';

const chainSchema = z
  .object({
    chainId: z.number().int().positive(),
    network: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes'),
    name: z.string().min(1).max(64),
    symbol: z.string().min(1).max(12).default('XDC'),
    epochLength: z.number().int().positive(),
    quorum: z.number().int().positive(),
    masternodeCount: z.number().int().positive(),
    rpcEnvKey: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'UPPER_SNAKE env var name').or(z.literal('')).default(''),
    explorerBaseUrl: z.string().url().startsWith('http').nullable().default(null),
  })
  .strict()
  .refine((c) => c.quorum <= c.masternodeCount, { message: 'quorum must not exceed masternodeCount', path: ['quorum'] });

const fileSchema = z.object({ chains: z.array(chainSchema) }).strict();

export type CustomChainsResult = { ok: true; chains: ChainConfig[] } | { ok: false; error: string };

/** Parse and validate file text. Pure: touches neither disk nor the registry. */
export function parseCustomChains(text: string): CustomChainsResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${(e as Error).message}` };
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  const builtinNetworks = new Set(listChains().map((c) => c.network));
  const ids = new Set<number>();
  const networks = new Set<string>();
  for (const c of parsed.data.chains) {
    if (hasRegistryEntry(c.chainId)) return { ok: false, error: `chainId ${c.chainId} already exists (built-ins cannot be overridden)` };
    if (ids.has(c.chainId)) return { ok: false, error: `duplicate chainId ${c.chainId}` };
    if (builtinNetworks.has(c.network) || networks.has(c.network)) return { ok: false, error: `duplicate network "${c.network}"` };
    ids.add(c.chainId);
    networks.add(c.network);
  }
  return {
    ok: true,
    chains: parsed.data.chains.map((c) => ({
      ...c,
      constantsVerified: false,
      favourite: false,
      features: { xdpos: true, masternodes: true, explorer: c.explorerBaseUrl !== null },
    })),
  };
}

/** Load the configured file and merge it. Never throws; logs a clear error when invalid. */
export function loadCustomChainsAtStartup(file = process.env.CUSTOM_CHAINS_FILE): number {
  const target = file ?? (fs.existsSync('config/chains.json') ? 'config/chains.json' : undefined);
  if (!target) return 0;
  let text: string;
  try {
    text = fs.readFileSync(path.resolve(target), 'utf8');
  } catch (e) {
    logger.error(`CUSTOM_CHAINS_FILE unreadable: ${(e as Error).message}`);
    return 0;
  }
  const res = parseCustomChains(text);
  if (!res.ok) {
    logger.error(`CUSTOM_CHAINS_FILE invalid, no custom chains loaded: ${res.error}`);
    return 0;
  }
  registerCustomChains(res.chains);
  logger.info(`Loaded ${res.chains.length} custom chain(s) from ${target}`);
  return res.chains.length;
}
