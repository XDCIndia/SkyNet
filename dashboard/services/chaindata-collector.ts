/** Periodic datadir-size collector (see lib/chaindata-collector.ts). Never throws. */
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from '@/lib/job-monitor';
import { collectChaindata } from '@/lib/chaindata-collector';

let _timer: NodeJS.Timeout | null = null;
let _boot: NodeJS.Timeout | null = null;
let _running = false;

export async function collectOnce(): Promise<void> {
  const chainIds = (process.env.CHAINDATA_CHAIN_IDS || '').split(',').filter(Boolean).map(Number).filter(Number.isFinite);
  if (chainIds.length === 0) return; // opt-in: set CHAINDATA_CHAIN_IDS
  const { rows } = await query(
    `SELECT id::text AS id, name, COALESCE(NULLIF(node_ip::text,''), host(ipv4)) AS ip
       FROM skynet.nodes WHERE chain_id = ANY($1::bigint[]) AND last_seen > now() - interval '1 day'`,
    [chainIds],
  );
  const sizes = await collectChaindata(rows, undefined, undefined, (m, c) => logger.warn(`[Chaindata] ${m}`, c));
  for (const [id, bytes] of sizes) {
    await query('UPDATE skynet.nodes SET datadir_bytes=$2, datadir_measured_at=now() WHERE id=$1::uuid', [id, bytes]);
  }
  logger.info('[Chaindata] cycle done', { nodes: rows.length, measured: sizes.size });
}

async function tick(): Promise<void> {
  if (_running) return; // slow du must not stack cycles
  _running = true;
  try { await collectOnce(); reportJobRun('ChaindataCollector', true); }
  catch (err) { reportJobRun('ChaindataCollector', false, err as Error); logger.error('[Chaindata] cycle error', err instanceof Error ? err : new Error(String(err))); }
  finally { _running = false; }
}

export function startChaindataCollector(): void {
  if (_boot || _timer) return;
  const ms = Math.max(60_000, parseInt(process.env.CHAINDATA_INTERVAL_MS || '600000', 10) || 600_000);
  _boot = setTimeout(() => { _boot = null; void tick(); _timer = setInterval(() => void tick(), ms); }, 30_000);
}

export function stopChaindataCollector(): void {
  if (_boot) clearTimeout(_boot); if (_timer) clearInterval(_timer);
  _boot = _timer = null;
}
