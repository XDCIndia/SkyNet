/**
 * XDC SkyNet — Penalty / Slashing Radar (#471) + Epoch Summaries (#473)
 *
 * Reads the rolling window of per-epoch duty reports (skynet.node_epoch_duty,
 * populated from agent heartbeat `epochDuty`) and projects penalty risk:
 *
 *   watch    — rolling 3-epoch miss rate > WATCH_MISS_RATE (10%)
 *              OR healthScore decaying 3+ consecutive heartbeats
 *   warning  — miss rate > WARNING_MISS_RATE (25%)
 *              → ETA = (PENALTY_MISS_THRESHOLD - missedSoFar) / missedPerEpoch
 *   critical — penalty projected next epoch
 *              OR clockOffsetMs > CRITICAL_CLOCK_OFFSET_MS (2000)
 *
 * Also emits per-epoch sealing summaries when an epoch closes.
 *
 * Dedup: node_penalty_risk holds the last alerted level; alerts fire only on
 * level change (prior penalty_risk alerts are resolved first so the engine
 * cooldown can't suppress escalations).
 */

import { getSharedPool } from '@/lib/db/shared-pool';
import { fireAlert } from './alert-trigger-engine';

const pool = getSharedPool();

const WATCH_MISS_RATE          = parseFloat(process.env.PENALTY_WATCH_MISS_RATE   || '0.10');
const WARNING_MISS_RATE        = parseFloat(process.env.PENALTY_WARNING_MISS_RATE || '0.25');
const PENALTY_MISS_THRESHOLD   = parseInt(process.env.PENALTY_MISS_THRESHOLD      || '50', 10);
const CRITICAL_CLOCK_OFFSET_MS = parseInt(process.env.PENALTY_CLOCK_OFFSET_MS     || '2000', 10);

type RiskLevel = 'none' | 'watch' | 'warning' | 'critical';

interface RiskAssessment {
  level: RiskLevel;
  missRate: number | null;
  etaEpochs: number | null;
  reason: string;
}

export async function runPenaltyRadar(): Promise<void> {
  const client = await pool.connect();
  try {
    await assessAllNodes(client);
    await summarizeClosedEpochs(client);
  } catch (err: any) {
    if (!err.message?.includes('does not exist')) {
      console.error('[PenaltyRadar] run error:', err.message);
    }
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────
// Risk assessment
// ─────────────────────────────────────────────────────────────

async function assessAllNodes(client: any): Promise<void> {
  // Nodes with duty reports in recent epochs
  const nodes = await client.query(`
    SELECT DISTINCT d.node_id, n.name AS node_name
    FROM skynet.node_epoch_duty d
    JOIN skynet.nodes n ON n.id = d.node_id AND n.is_active = true
    WHERE d.updated_at > NOW() - INTERVAL '6 hours'
  `);

  for (const row of nodes.rows) {
    try {
      const assessment = await assessNode(client, row.node_id);
      if (!assessment) continue;
      await applyAssessment(client, row.node_id, row.node_name, assessment);
    } catch (err: any) {
      console.error(`[PenaltyRadar] assess error for node ${row.node_id}:`, err.message);
    }
  }
}

async function assessNode(client: any, nodeId: string): Promise<RiskAssessment | null> {
  // Rolling 3-epoch window (most recent first)
  const duty = await client.query(
    `SELECT epoch, assigned, sealed, missed, clock_offset_ms
     FROM skynet.node_epoch_duty
     WHERE node_id = $1
     ORDER BY epoch DESC
     LIMIT 3`,
    [nodeId]
  );
  if (duty.rows.length === 0) return null;

  const current = duty.rows[0];
  const totalAssigned = duty.rows.reduce((s: number, r: any) => s + (r.assigned || 0), 0);
  const totalMissed = duty.rows.reduce((s: number, r: any) => s + (r.missed || 0), 0);
  const missRate = totalAssigned > 0 ? totalMissed / totalAssigned : 0;
  const missedPerEpoch = totalMissed / duty.rows.length;
  const missedSoFar: number = current.missed || 0;
  const clockOffset: number | null = current.clock_offset_ms;

  // healthScore decaying 3+ consecutive heartbeats (latest 4 samples)
  const health = await client.query(
    `SELECT health_score
     FROM skynet.node_metrics
     WHERE node_id = $1 AND health_score IS NOT NULL
     ORDER BY collected_at DESC
     LIMIT 4`,
    [nodeId]
  );
  const scores: number[] = health.rows.map((r: any) => r.health_score);
  let healthDecaying = false;
  if (scores.length >= 4) {
    healthDecaying = scores[0]! < scores[1]! && scores[1]! < scores[2]! && scores[2]! < scores[3]!;
  }

  // ── Level decision ──
  if (clockOffset !== null && clockOffset > CRITICAL_CLOCK_OFFSET_MS) {
    return {
      level: 'critical',
      missRate,
      etaEpochs: 0,
      reason: `clock offset ${clockOffset}ms > ${CRITICAL_CLOCK_OFFSET_MS}ms — clock-skewed validators miss slots`,
    };
  }

  if (missRate > WARNING_MISS_RATE) {
    const eta = missedPerEpoch > 0
      ? Math.max(0, (PENALTY_MISS_THRESHOLD - missedSoFar) / missedPerEpoch)
      : null;
    if (eta !== null && eta <= 1) {
      return {
        level: 'critical',
        missRate,
        etaEpochs: eta,
        reason: `penalty projected next epoch — missed ${missedSoFar}/${PENALTY_MISS_THRESHOLD} threshold at ${(missRate * 100).toFixed(1)}% miss rate`,
      };
    }
    return {
      level: 'warning',
      missRate,
      etaEpochs: eta,
      reason: `miss rate ${(missRate * 100).toFixed(1)}% over last ${duty.rows.length} epoch(s) (${totalMissed}/${totalAssigned} slots)` +
        (eta !== null ? ` — penalty in ~${eta.toFixed(1)} epochs at this trend` : ''),
    };
  }

  if (missRate > WATCH_MISS_RATE) {
    return {
      level: 'watch',
      missRate,
      etaEpochs: null,
      reason: `miss rate ${(missRate * 100).toFixed(1)}% over last ${duty.rows.length} epoch(s) (${totalMissed}/${totalAssigned} slots)`,
    };
  }

  if (healthDecaying) {
    return {
      level: 'watch',
      missRate,
      etaEpochs: null,
      reason: `healthScore decaying 3+ consecutive heartbeats (${scores[3]} → ${scores[0]})`,
    };
  }

  return { level: 'none', missRate, etaEpochs: null, reason: '' };
}

async function applyAssessment(
  client: any,
  nodeId: string,
  nodeName: string,
  assessment: RiskAssessment
): Promise<void> {
  // Last alerted level
  const prev = await client.query(
    `SELECT risk_level FROM skynet.node_penalty_risk WHERE node_id = $1`,
    [nodeId]
  );
  const prevLevel: RiskLevel = prev.rows[0]?.risk_level ?? 'none';

  await client.query(
    `INSERT INTO skynet.node_penalty_risk (node_id, risk_level, miss_rate, eta_epochs, reason, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (node_id) DO UPDATE SET
       risk_level = EXCLUDED.risk_level,
       miss_rate  = EXCLUDED.miss_rate,
       eta_epochs = EXCLUDED.eta_epochs,
       reason     = EXCLUDED.reason,
       updated_at = NOW()`,
    [nodeId, assessment.level, assessment.missRate, assessment.etaEpochs, assessment.reason]
  );

  if (assessment.level === prevLevel) return; // dedup: one alert per level change

  // Resolve prior penalty_risk alerts so escalation isn't cooldown-suppressed
  await client.query(
    `UPDATE skynet.alerts SET status = 'resolved', resolved_at = NOW()
     WHERE rule_type = 'penalty_risk' AND node_id = $1 AND status != 'resolved'`,
    [nodeId]
  );

  if (assessment.level === 'none' || assessment.level === 'watch') return; // only alert at warning+

  await fireAlert(client, {
    ruleType: 'penalty_risk',
    nodeId,
    nodeName,
    severity: assessment.level === 'critical' ? 'critical' : 'warning',
    title: `Penalty risk ${assessment.level.toUpperCase()}: ${nodeName}`,
    message: assessment.reason,
  });
}

// ─────────────────────────────────────────────────────────────
// Epoch-end sealing summaries (#473)
// ─────────────────────────────────────────────────────────────

async function summarizeClosedEpochs(client: any): Promise<void> {
  // An epoch is closed for a node once a newer epoch row exists
  const closed = await client.query(`
    SELECT d.node_id, n.name AS node_name, d.epoch, d.assigned, d.sealed, d.missed
    FROM skynet.node_epoch_duty d
    JOIN skynet.nodes n ON n.id = d.node_id
    WHERE d.summarized = false
      AND d.in_set = true
      AND EXISTS (
        SELECT 1 FROM skynet.node_epoch_duty newer
        WHERE newer.node_id = d.node_id AND newer.epoch > d.epoch
      )
    LIMIT 200
  `);

  for (const row of closed.rows) {
    await client.query(
      `UPDATE skynet.node_epoch_duty SET summarized = true WHERE node_id = $1 AND epoch = $2`,
      [row.node_id, row.epoch]
    );

    // In-app summary: info alert only when slots were missed; quiet epochs just
    // get marked summarized (full history is in node_epoch_duty).
    if ((row.missed || 0) > 0) {
      await fireAlert(client, {
        ruleType: 'epoch_summary',
        nodeId: row.node_id,
        nodeName: row.node_name,
        severity: 'info',
        title: `Epoch ${row.epoch} summary: ${row.node_name}`,
        message: `Sealed ${row.sealed}/${row.assigned} assigned slots (${row.missed} missed)`,
        extraKey: `epoch-summary-${row.node_id}-${row.epoch}`,
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Scheduler
// ─────────────────────────────────────────────────────────────

let _radarInterval: NodeJS.Timeout | null = null;

export function startPenaltyRadar(intervalMs = 60_000): void {
  if (_radarInterval) return;
  // Delay first run to let the DB/migrations settle on startup
  setTimeout(() => {
    runPenaltyRadar().catch(err => console.error('[PenaltyRadar] initial run error:', err));
  }, 45_000);
  _radarInterval = setInterval(() => {
    runPenaltyRadar().catch(err => console.error('[PenaltyRadar] error:', err));
  }, intervalMs);
  console.log(`[PenaltyRadar] started, interval=${intervalMs}ms, watch>${WATCH_MISS_RATE * 100}%, warning>${WARNING_MISS_RATE * 100}%, threshold=${PENALTY_MISS_THRESHOLD} misses`);
}

export function stopPenaltyRadar(): void {
  if (_radarInterval) {
    clearInterval(_radarInterval);
    _radarInterval = null;
  }
}
