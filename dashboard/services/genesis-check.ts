/** Periodic genesis classifier (#1327; see lib/genesis-check.ts). Never throws. */
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from '@/lib/job-monitor';
import { runGenesisCheck } from '@/lib/genesis-check';

let _timer: NodeJS.Timeout | null = null;
let _boot: NodeJS.Timeout | null = null;
let _running = false;

async function tick(): Promise<void> {
  if (_running) return; // slow RPC must not stack cycles
  _running = true;
  try {
    const changed = await runGenesisCheck((sql, params) => query(sql, params));
    reportJobRun('GenesisCheck', true);
    if (changed) logger.info('[GenesisCheck] statuses changed', { changed });
  } catch (err) {
    reportJobRun('GenesisCheck', false, err as Error);
    logger.error('[GenesisCheck] cycle error', err instanceof Error ? err : new Error(String(err)));
  } finally { _running = false; }
}

export function startGenesisCheck(): void {
  if (_boot || _timer) return;
  const ms = Math.max(60_000, parseInt(process.env.GENESIS_CHECK_INTERVAL_MS || '300000', 10) || 300_000);
  _boot = setTimeout(() => { _boot = null; void tick(); _timer = setInterval(() => void tick(), ms); }, 20_000);
}

export function stopGenesisCheck(): void {
  if (_boot) { clearTimeout(_boot); _boot = null; }
  if (_timer) { clearInterval(_timer); _timer = null; }
}
