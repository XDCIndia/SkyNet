/**
 * DB collection layer for staking-contract flow metrics + masternode churn
 * alerts (issue #675).
 *
 * Reads ABI-decoded XDCValidator staking-contract events from
 * skynet.chain_logs (written by the chain indexer, #679 / migration 199),
 * hands them to the pure computation layer in lib/staking-flows.ts, and
 * fires churn alerts into skynet.alerts when the churn threshold is met —
 * deduped by fingerprint and best-effort, mirroring the one-shot alert
 * pattern in lib/masternode-lifecycle.ts (#743). Kept separate so the
 * computation layer stays pure and unit-testable.
 */

import { queryAll, queryOne } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  STAKING_CHAIN_ID,
  STAKING_CONTRACT_ADDRESS,
  STAKING_EVENT_NAMES,
  buildStakingFlowReport,
  assessMasternodeChurn,
  type ChurnAlert,
  type ChurnAssessment,
  type StakingFlowEvent,
  type StakingFlowReport,
} from '@/lib/staking-flows';

interface StakingLogRow {
  event_name: string | null;
  decoded: unknown;
  block_number: number | string | null;
}

/** Extract a decoded arg value by name from the chain-indexer payload. */
function decodedArg(decoded: any, name: string): string | null {
  if (!decoded || !Array.isArray(decoded.args)) return null;
  const arg = decoded.args.find((a: any) => a && a.name === name);
  return arg && typeof arg.value === 'string' ? arg.value : null;
}

function rowToEvent(row: StakingLogRow): StakingFlowEvent | null {
  if (!row.event_name) return null;
  let decoded: any = row.decoded;
  if (typeof decoded === 'string') {
    try {
      decoded = JSON.parse(decoded);
    } catch {
      decoded = null;
    }
  }
  return {
    eventName: row.event_name,
    candidate: decodedArg(decoded, '_candidate'),
    actor: decodedArg(decoded, '_voter') ?? decodedArg(decoded, '_owner'),
    capWei: decodedArg(decoded, '_cap'),
    blockNumber: row.block_number != null ? Number(row.block_number) : null,
  };
}

/**
 * Collect decoded staking-contract events whose block falls inside the
 * rolling window. Block time comes from chain_blocks.timestamp, falling
 * back to the log's indexed_at when the block row has no timestamp.
 */
export async function collectStakingFlowEvents(windowHours: number): Promise<StakingFlowEvent[]> {
  const rows = await queryAll(
    `SELECT l.event_name, l.decoded, l.block_number
       FROM skynet.chain_logs l
       LEFT JOIN skynet.chain_blocks b
         ON b.chain_id = l.chain_id AND b.number = l.block_number
      WHERE l.chain_id = $1
        AND l.address = $2
        AND l.event_name = ANY($3)
        AND COALESCE(b.timestamp, l.indexed_at) >= NOW() - make_interval(hours => $4)
      ORDER BY l.block_number ASC, l.log_index ASC`,
    [STAKING_CHAIN_ID, STAKING_CONTRACT_ADDRESS, STAKING_EVENT_NAMES, windowHours]
  );

  return (rows as StakingLogRow[])
    .map(rowToEvent)
    .filter((e): e is StakingFlowEvent => e != null);
}

/**
 * Fire churn alerts into skynet.alerts, deduped by fingerprint so a breach
 * produces one alert per hour bucket. Best-effort: the alerts table is
 * shared infrastructure, so delivery failures are logged, never thrown.
 * Returns the alerts that were fired (or attempted).
 */
export async function fireChurnAlerts(alerts: ChurnAlert[]): Promise<ChurnAlert[]> {
  for (const alert of alerts) {
    try {
      await queryOne(
        `INSERT INTO skynet.alerts
           (node_id, node_name, rule_type, severity, title, message, status, fingerprint, triggered_at)
         VALUES (NULL, 'network', 'masternode_churn', $1, $2, $3, 'active', $4, NOW())
         ON CONFLICT DO NOTHING`,
        [alert.severity, alert.title, alert.message, alert.fingerprint]
      );
    } catch (error) {
      logger.warn('[StakingFlows] Failed to fire masternode churn alert', {
        fingerprint: alert.fingerprint,
        error: (error as Error).message,
      });
    }
  }
  return alerts;
}

export interface StakingFlowReportWithAlerts extends StakingFlowReport {
  churnAssessment: ChurnAssessment;
}

/**
 * Build the staking-flow report from live DB inputs and fire churn alerts
 * when the threshold is met. Called lazily from the read path; throws the
 * underlying DB error so the route can degrade on missing tables (42P01).
 */
export async function buildStakingFlowsFromDb(
  windowHours: number,
  churnThreshold: number
): Promise<StakingFlowReportWithAlerts> {
  const events = await collectStakingFlowEvents(windowHours);
  const report = buildStakingFlowReport(events, { windowHours });
  const churnAssessment = assessMasternodeChurn(report, { threshold: churnThreshold });

  if (churnAssessment.alerts.length > 0) {
    await fireChurnAlerts(churnAssessment.alerts);
  }

  return { ...report, churnAssessment };
}
