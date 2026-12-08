/**
 * Server-side fork-schedule lookup for any chain id (#1266).
 *
 * Order: the curated built-in schedule (lib/network-upgrades.ts), else the
 * genesis config an admin uploaded (skynet.chain_genesis), else none.
 */
import { queryAll, queryOne } from '@/lib/db';
import { getNetworkSchedule, NETWORK_UPGRADES, type NetworkSchedule } from '@/lib/network-upgrades';
import { scheduleFromGenesis } from '@/lib/genesis-schedule';

interface GenesisRow {
  chain_id: number | string;
  label: string;
  config: unknown;
  uploaded_at?: string | null;
}

/** True when the table is missing (migration 304 not applied yet). */
function isMissingTable(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === '42P01';
}

export async function resolveNetworkSchedule(chainId: number): Promise<NetworkSchedule | undefined> {
  const builtin = getNetworkSchedule(chainId);
  if (builtin) return builtin;
  let row: GenesisRow | null;
  try {
    row = await queryOne<GenesisRow>(
      `SELECT chain_id, label, config FROM skynet.chain_genesis WHERE chain_id = $1`,
      [chainId]
    );
  } catch (e) {
    if (isMissingTable(e)) return undefined;
    throw e;
  }
  if (!row) return undefined;
  const res = scheduleFromGenesis(row.config, { label: row.label, expectedChainId: chainId });
  return res.ok ? res.schedule : undefined;
}

export interface ScheduleListEntry {
  chainId: number;
  label: string;
  source: 'builtin' | 'genesis' | 'none';
  uploadedAt?: string | null;
}

/**
 * Every chain the page can offer: built-ins, uploaded genesis files, and chains
 * SkyNet has seen nodes for (source 'none' = no schedule yet, upload one).
 */
export async function listScheduleChains(): Promise<ScheduleListEntry[]> {
  const out = new Map<number, ScheduleListEntry>();
  for (const s of NETWORK_UPGRADES) out.set(s.chainId, { chainId: s.chainId, label: s.label, source: 'builtin' });

  try {
    const rows = await queryAll<GenesisRow>(
      `SELECT chain_id, label, uploaded_at FROM skynet.chain_genesis ORDER BY chain_id`
    );
    for (const r of rows) {
      const id = Number(r.chain_id);
      if (!Number.isFinite(id) || out.has(id)) continue;
      out.set(id, { chainId: id, label: r.label, source: 'genesis', uploadedAt: r.uploaded_at ?? null });
    }
  } catch (e) {
    if (!isMissingTable(e)) throw e;
  }

  const seen = await queryAll<{ chain_id: number | string }>(
    `SELECT DISTINCT chain_id FROM skynet.nodes WHERE chain_id IS NOT NULL`
  );
  for (const r of seen) {
    const id = Number(r.chain_id);
    if (!Number.isSafeInteger(id) || id <= 0 || out.has(id)) continue;
    out.set(id, { chainId: id, label: `Chain ${id}`, source: 'none' });
  }

  const rank = { builtin: 0, genesis: 1, none: 2 } as const;
  return [...out.values()].sort((a, b) => rank[a.source] - rank[b.source] || a.chainId - b.chainId);
}
