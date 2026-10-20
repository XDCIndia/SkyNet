/**
 * skynet.watchlist (migration 262) plus the event reads the watchlist alerts
 * need. Executor-injected like sealing-stats.ts so tests pass a stub.
 */

export type Exec<R = any> = (sql: string, params?: any[]) => Promise<R>;

export interface WatchlistRow {
  id: number;
  operator_id: number;
  operator_slug?: string;
  address: string;
  on_penalty: boolean;
  on_resign: boolean;
  on_reward_shortfall: boolean;
  on_missed_seal: boolean;
  created_at: string;
}

export interface WatchToggles {
  onPenalty: boolean;
  onResign: boolean;
  onRewardShortfall: boolean;
  onMissedSeal: boolean;
}

export async function operatorIdBySlug(exec: Exec<{ rows: Array<{ id: string | number }> }>, slug: string): Promise<number | null> {
  const res = await exec(`SELECT id FROM skynet.operators WHERE slug = $1`, [slug]);
  return res.rows[0] ? Number(res.rows[0].id) : null;
}

export function listWatchlist(exec: Exec<{ rows: WatchlistRow[] }>, operatorId: number): Promise<{ rows: WatchlistRow[] }> {
  return exec(
    `SELECT id, operator_id, address, on_penalty, on_resign, on_reward_shortfall, on_missed_seal, created_at
       FROM skynet.watchlist WHERE operator_id = $1 ORDER BY created_at DESC, id DESC`,
    [operatorId]
  );
}

/** Inserts; a duplicate (operator, address) returns null (caller answers 409). */
export async function addWatch(
  exec: Exec<{ rows: WatchlistRow[] }>,
  operatorId: number,
  address: string,
  t: WatchToggles
): Promise<WatchlistRow | null> {
  const res = await exec(
    `INSERT INTO skynet.watchlist (operator_id, address, on_penalty, on_resign, on_reward_shortfall, on_missed_seal)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (operator_id, address) DO NOTHING
     RETURNING id, operator_id, address, on_penalty, on_resign, on_reward_shortfall, on_missed_seal, created_at`,
    [operatorId, address, t.onPenalty, t.onResign, t.onRewardShortfall, t.onMissedSeal]
  );
  return res.rows[0] ?? null;
}

export async function removeWatch(exec: Exec<{ rows: unknown[] }>, operatorId: number, address: string): Promise<boolean> {
  const res = await exec(
    `DELETE FROM skynet.watchlist WHERE operator_id = $1 AND address = $2 RETURNING id`,
    [operatorId, address]
  );
  return res.rows.length > 0;
}

/** Every watch entry with its operator slug (the alert job fans out from this). */
export function allWatchEntries(exec: Exec<{ rows: WatchlistRow[] }>): Promise<{ rows: WatchlistRow[] }> {
  return exec(
    `SELECT w.id, w.operator_id, o.slug AS operator_slug, w.address,
            w.on_penalty, w.on_resign, w.on_reward_shortfall, w.on_missed_seal, w.created_at
       FROM skynet.watchlist w JOIN skynet.operators o ON o.id = w.operator_id`
  );
}

export function recentResignations(
  exec: Exec<{ rows: Array<{ address: string; resigned_at: string }> }>,
  addresses: string[],
  sinceMinutes: number
): Promise<{ rows: Array<{ address: string; resigned_at: string }> }> {
  return exec(
    `SELECT LOWER(address) AS address, resigned_at
       FROM skynet.masternode_lifecycle
      WHERE LOWER(address) = ANY($1::text[])
        AND resigned_at >= NOW() - ($2 || ' minutes')::interval`,
    [addresses, String(sinceMinutes)]
  );
}

export function recentRewardShortfalls(
  exec: Exec<{ rows: Array<{ address: string; epoch: number; shortfall_pct: string }> }>,
  addresses: string[],
  sinceMinutes: number
): Promise<{ rows: Array<{ address: string; epoch: number; shortfall_pct: string }> }> {
  return exec(
    `SELECT LOWER(address) AS address, epoch, shortfall_pct
       FROM skynet.reward_shortfalls
      WHERE LOWER(address) = ANY($1::text[])
        AND detected_at >= NOW() - ($2 || ' minutes')::interval`,
    [addresses, String(sinceMinutes)]
  );
}
