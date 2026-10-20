// Ingest denylist (#1141). Relative imports only: also loaded by the
// standalone ethstats pm2 process (ethstats-server.ts), where '@/' is absent.
import { BlockList, isIP } from 'node:net';

export type DenylistKind = 'ip' | 'cidr' | 'node_id' | 'chain_pattern';

export interface DenylistEntry {
  id: number | string;
  kind: DenylistKind;
  value: string;
  reason?: string | null;
  expires_at?: Date | string | null;
}

export interface DenylistProbe {
  ip?: string | null;
  nodeId?: string | null;
  chain?: string | number | null;
}

export interface DenylistQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Strip IPv4-mapped IPv6 prefix and zone so '::ffff:1.2.3.4' matches '1.2.3.4'. */
function normalizeIp(ip: string): string {
  return ip.trim().replace(/^::ffff:/i, '').replace(/%.*$/, '');
}

function ipMatches(entry: DenylistEntry, ip: string): boolean {
  const fam = isIP(ip);
  if (!fam) return false;
  const type = fam === 6 ? 'ipv6' : 'ipv4';
  const bl = new BlockList();
  try {
    if (entry.kind === 'ip') {
      const v = normalizeIp(entry.value);
      const vf = isIP(v);
      if (!vf) return false;
      bl.addAddress(v, vf === 6 ? 'ipv6' : 'ipv4');
      return bl.check(ip, type);
    }
    const [net, prefixRaw] = entry.value.split('/');
    const prefix = Number(prefixRaw);
    const base = normalizeIp(net ?? '');
    const bf = isIP(base);
    if (!bf || !Number.isInteger(prefix)) return false;
    bl.addSubnet(base, prefix, bf === 6 ? 'ipv6' : 'ipv4');
    return bl.check(ip, type);
  } catch {
    return false; // malformed entry never matches (and never throws on the hot path)
  }
}

/** '*' glob, case-insensitive, whole-string match. */
export function chainPatternMatches(pattern: string, chain: string): boolean {
  const re = pattern
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${re}$`, 'i').test(chain);
}

/** Pure matcher: first non-expired entry hitting the probe, else null. */
export function matchDenylist(
  entries: DenylistEntry[],
  probe: DenylistProbe,
  now: Date = new Date(),
): DenylistEntry | null {
  const ip = probe.ip ? normalizeIp(probe.ip) : '';
  const nodeId = probe.nodeId ? String(probe.nodeId) : '';
  const chain = probe.chain != null ? String(probe.chain) : '';
  for (const e of entries) {
    if (e.expires_at && new Date(e.expires_at).getTime() <= now.getTime()) continue;
    if ((e.kind === 'ip' || e.kind === 'cidr') && ip && ipMatches(e, ip)) return e;
    if (e.kind === 'node_id' && nodeId && e.value === nodeId) return e;
    if (e.kind === 'chain_pattern' && chain && chainPatternMatches(e.value, chain)) return e;
  }
  return null;
}

const TTL_MS = 30_000;
const AUDIT_MIN_INTERVAL_MS = 60_000;
let cache: { at: number; entries: DenylistEntry[] } | null = null;
const auditLast = new Map<string, number>();

export function resetDenylistCache(): void {
  cache = null;
  auditLast.clear();
}

/** Load entries with a 30 s cache. Fails OPEN (stale/empty list) on DB error. */
export async function loadDenylist(db: DenylistQueryable, nowMs = Date.now()): Promise<DenylistEntry[]> {
  if (cache && nowMs - cache.at < TTL_MS) return cache.entries;
  try {
    const res = await db.query(
      `SELECT id, kind, value, reason, expires_at FROM skynet.ingest_denylist
       WHERE expires_at IS NULL OR expires_at > NOW()`,
    );
    cache = { at: nowMs, entries: res.rows as unknown as DenylistEntry[] };
  } catch (err) {
    console.error('[ingest-denylist] load failed, failing open:', (err as Error)?.message);
    // Back off for one TTL so a dead table is not hammered per request.
    cache = { at: nowMs, entries: cache?.entries ?? [] };
  }
  return cache.entries;
}

/** One audit finding per rejection, rate-limited per entry (1/min). Never throws. */
export async function auditDenylistRejection(
  db: DenylistQueryable,
  entry: DenylistEntry,
  probe: DenylistProbe,
  nowMs = Date.now(),
): Promise<void> {
  const key = String(entry.id);
  const last = auditLast.get(key);
  if (last !== undefined && nowMs - last < AUDIT_MIN_INTERVAL_MS) return;
  auditLast.set(key, nowMs);
  try {
    await db.query(
      `INSERT INTO skynet.ingest_audit_findings (kind, severity, node_name, title, detail, meta)
       VALUES ('denylist_reject', 'warning', $1, $2, $3, $4)`,
      [
        probe.nodeId ?? null,
        `Ingest request denied by ${entry.kind} entry`,
        entry.reason ?? null,
        JSON.stringify({ entryId: entry.id, kind: entry.kind, value: entry.value, ip: probe.ip ?? null }),
      ],
    );
  } catch (err) {
    console.error('[ingest-denylist] audit write failed:', (err as Error)?.message);
  }
}

/** Load + match + audit. Returns the matching entry (caller rejects) or null. */
export async function checkDenylist(
  db: DenylistQueryable,
  probe: DenylistProbe,
): Promise<DenylistEntry | null> {
  const entries = await loadDenylist(db);
  if (entries.length === 0) return null;
  const hit = matchDenylist(entries, probe);
  if (hit) await auditDenylistRejection(db, hit, probe);
  return hit;
}
