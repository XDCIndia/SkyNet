/** Server side of the PQC badge (#1270): measure, badge, store one history row per chain per 10 min. */
import { query } from './db';
import { getPqStatus, type PqRow } from './pq-status';
import { badgeOf, notCoveredOf, type PqcLevel, type PqcVerification } from './pqc-badge';
import { getAcvp, type AcvpResult } from './pqc-acvp';
import { getNetworkSchedule } from './network-upgrades';

export interface PqcHistoryItem { checkedAt: string; badge: string; level: string; verification: PqcVerification; blockFrom: number | null; blockTo: number | null }
export interface PqcBadgeResult {
  chainId: number;
  badge: string;
  level: PqcLevel;
  verification: PqcVerification;
  /** Why the badge is Declared (empty when Verified). */
  reasons: string[];
  rows: PqRow[];
  notCovered: string[];
  activations: { name: string; block: number | null; note?: string }[];
  checks: { acvp: AcvpResult; sizesMatchDeclared: boolean; mismatch: boolean; qcSignatures: 'size-checked'; qcCryptographicallyVerified: boolean; blockRange: { from: number; to: number } | null };
  lastCheckedAt: string;
  history: PqcHistoryItem[];
}

const TTL_MS = 60_000;
const cache = new Map<number, { at: number; value: PqcBadgeResult }>();

export async function readHistory(chainId: number, limit = 10): Promise<PqcHistoryItem[]> {
  try {
    const r = await query(`SELECT checked_at, badge, verification, block_from, block_to, results->>'level' AS level FROM skynet.pqc_badge_checks WHERE chain_id = $1 ORDER BY checked_at DESC LIMIT $2`, [chainId, limit]);
    return r.rows.map((x: any) => ({ checkedAt: new Date(x.checked_at).toISOString(), badge: x.badge, level: x.level, verification: x.verification, blockFrom: x.block_from == null ? null : Number(x.block_from), blockTo: x.block_to == null ? null : Number(x.block_to) }));
  } catch { return []; } // no DB (dev, tests): the badge still works, history is empty
}

/** Insert only when the chain has no row from the last 10 minutes (one statement, so concurrent requests cannot double-write). */
async function writeHistory(v: PqcBadgeResult): Promise<void> {
  const { from, to } = v.checks.blockRange ?? { from: null, to: null };
  await query(
    `INSERT INTO skynet.pqc_badge_checks (chain_id, checked_at, block_from, block_to, badge, verification, results)
     SELECT $1, $2, $3, $4, $5, $6, $7::jsonb
     WHERE NOT EXISTS (SELECT 1 FROM skynet.pqc_badge_checks WHERE chain_id = $1 AND checked_at > now() - interval '10 minutes')`,
    [v.chainId, v.lastCheckedAt, from, to, v.badge, v.verification, JSON.stringify({ level: v.level, reasons: v.reasons, acvp: { ran: v.checks.acvp.ran, passed: v.checks.acvp.passed, tamperedTotal: v.checks.acvp.tamperedTotal, tamperedRejected: v.checks.acvp.tamperedRejected }, notCovered: v.notCovered, rows: v.rows.map((r) => ({ layer: r.layer, status: r.status, scheme: r.scheme, source: r.evidence.source })) })],
  ).catch(() => undefined);
}

export async function getPqcBadge(chainId: number, now = new Date()): Promise<PqcBadgeResult> {
  const hit = cache.get(chainId);
  if (hit && now.getTime() - hit.at < TTL_MS) return hit.value;
  const status = await getPqStatus(chainId, now);
  await new Promise((r) => setImmediate(r)); // ponytail: ACVP (~2 s pure JS) runs once per process on this thread; move to a worker_thread if it ever hurts
  const acvp = getAcvp();
  const consensusCrypto = false; // no PQ client source on hand to fix the signed-message format, so QC/seal crypto is not verified
  const b = badgeOf({ rows: status.rows, acvp, consensusCrypto });
  const head = status.headBlock ?? null;
  const tx = status.rows.find((r) => r.layer === 'execution_transactions');
  const from = tx?.evidence.origin.match(/blocks (\d+)–/)?.[1];
  const value: PqcBadgeResult = {
    chainId, badge: `${b.label} · ${b.verification === 'verified' ? 'Verified' : 'Declared'}`, level: b.level, verification: b.verification, reasons: b.reasons,
    rows: status.rows, notCovered: notCoveredOf(status.rows, b.level, consensusCrypto),
    activations: (getNetworkSchedule(chainId)?.upgrades ?? []).filter((u) => u.pq).map((u) => ({ name: u.name, block: u.block, note: u.note })),
    checks: { acvp, sizesMatchDeclared: !status.rows.some((r) => r.mismatch) && status.rows.some((r) => r.evidence.source === 'measured'), mismatch: status.rows.some((r) => r.mismatch), qcSignatures: 'size-checked', qcCryptographicallyVerified: consensusCrypto, blockRange: head == null ? null : { from: from ? Number(from) : head, to: head } },
    lastCheckedAt: status.measuredAt, history: [],
  };
  await writeHistory(value);
  value.history = await readHistory(chainId);
  cache.set(chainId, { at: now.getTime(), value });
  return value;
}
