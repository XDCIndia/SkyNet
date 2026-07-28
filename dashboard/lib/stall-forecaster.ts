/**
 * XDC SkyNet — Predictive Stall Detection (#478)
 *
 * Forecasts "this node will stall within ~1 hour" from the healthScore time
 * series that agents already send every 30s. Pure server-side heuristics (v1,
 * no ML):
 *
 *   Signals (per node, 60-min rolling window over node_metrics):
 *     - healthScore slope (points/hour)
 *     - disk fill rate (GB/hour) → hours until disk full
 *     - peer-count decay (peers/hour)
 *
 *   Levels:
 *     watch     — anomalous decay on any signal
 *     predicted — stall ETA < PREDICTED_ETA_MINUTES (default 120)
 *
 *   Confidence: low (1 weak signal) | medium (1 strong) | high (2+ signals)
 *
 * Feedback loop: every forecast is persisted with an episode id; the job
 * later resolves each episode as stalled / recovered / expired so accuracy
 * stats can be computed and thresholds tuned from real data.
 */

import { getSharedPool } from '@/lib/db/shared-pool';
import { fireAlert } from './alert-trigger-engine';

const pool = getSharedPool();

const WINDOW_MINUTES        = parseInt(process.env.STALL_WINDOW_MINUTES    || '60', 10);
const PREDICTED_ETA_MINUTES = parseInt(process.env.STALL_PREDICTED_ETA_MIN || '120', 10);
const HEALTH_SLOPE_WATCH    = parseFloat(process.env.STALL_HEALTH_SLOPE_WATCH || '-10'); // pts/hour
const HEALTH_FLOOR          = 20;    // healthScore at which a stall is assumed imminent
const DISK_FILL_WATCH_GBH   = parseFloat(process.env.STALL_DISK_FILL_GBH   || '0.5');
const DISK_HOURS_WATCH      = 24;    // only flag disk when full within 24h
const PEER_DECAY_WATCH      = parseFloat(process.env.STALL_PEER_DECAY      || '-5'); // peers/hour
const EPISODE_EXPIRY_HOURS  = 6;

interface Signal {
  etaMinutes: number | null;
  reason: string;
  strong: boolean;
}

interface Forecast {
  level: 'watch' | 'predicted';
  etaMinutes: number | null;
  confidence: 'low' | 'medium' | 'high';
  reasons: string[];
  healthSlope: number | null;
  diskFillGbh: number | null;
  peerDecay: number | null;
}

export async function runStallForecaster(): Promise<void> {
  const client = await pool.connect();
  try {
    await forecastAllNodes(client);
    await resolveEpisodes(client);
  } catch (err: any) {
    if (!err.message?.includes('does not exist')) {
      console.error('[StallForecaster] run error:', err.message);
    }
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────
// Forecasting
// ─────────────────────────────────────────────────────────────

async function forecastAllNodes(client: any): Promise<void> {
  const nodes = await client.query(
    `SELECT id, name FROM skynet.nodes WHERE is_active = true AND status != 'offline'`
  );

  for (const node of nodes.rows) {
    try {
      const forecast = await forecastNode(client, node.id);
      await applyForecast(client, node.id, node.name, forecast);
    } catch (err: any) {
      console.error(`[StallForecaster] error for node ${node.id}:`, err.message);
    }
  }
}

async function forecastNode(client: any, nodeId: string): Promise<Forecast | null> {
  const metrics = await client.query(
    `SELECT health_score, peer_count, disk_used_gb, disk_total_gb, collected_at
     FROM skynet.node_metrics
     WHERE node_id = $1 AND collected_at > NOW() - INTERVAL '${WINDOW_MINUTES} minutes'
     ORDER BY collected_at ASC`,
    [nodeId]
  );

  const rows = metrics.rows;
  if (rows.length < 4) return null; // not enough history to trend

  const first = rows[0];
  const last = rows[rows.length - 1];
  const hours = Math.max(
    (new Date(last.collected_at).getTime() - new Date(first.collected_at).getTime()) / 3_600_000,
    1 / 60 // guard against identical timestamps
  );

  // healthScore slope (use first/last non-null samples)
  const healthRows = rows.filter((r: any) => r.health_score !== null);
  let healthSlope: number | null = null;
  if (healthRows.length >= 2) {
    const hFirst = healthRows[0];
    const hLast = healthRows[healthRows.length - 1];
    const hHours = Math.max(
      (new Date(hLast.collected_at).getTime() - new Date(hFirst.collected_at).getTime()) / 3_600_000,
      1 / 60
    );
    healthSlope = (hLast.health_score - hFirst.health_score) / hHours;
  }

  const diskFillGbh = first.disk_used_gb !== null && last.disk_used_gb !== null
    ? (last.disk_used_gb - first.disk_used_gb) / hours
    : null;
  const peerDecay = first.peer_count !== null && last.peer_count !== null
    ? (last.peer_count - first.peer_count) / hours
    : null;

  const signals: Signal[] = [];

  // Signal 1: healthScore decay → time to health floor
  if (healthSlope !== null && healthSlope < HEALTH_SLOPE_WATCH && last.health_score !== null) {
    const etaHours = (last.health_score - HEALTH_FLOOR) / -healthSlope;
    signals.push({
      etaMinutes: Math.max(0, Math.round(etaHours * 60)),
      reason: `healthScore falling ${Math.abs(healthSlope).toFixed(1)} pts/h (${last.health_score} now)`,
      strong: healthSlope < HEALTH_SLOPE_WATCH * 2,
    });
  }

  // Signal 2: disk fill → full
  if (diskFillGbh !== null && diskFillGbh > DISK_FILL_WATCH_GBH &&
      last.disk_total_gb !== null && last.disk_used_gb !== null) {
    const hoursToFull = (last.disk_total_gb - last.disk_used_gb) / diskFillGbh;
    if (hoursToFull > 0 && hoursToFull < DISK_HOURS_WATCH) {
      signals.push({
        etaMinutes: Math.round(hoursToFull * 60),
        reason: `disk fill ${diskFillGbh.toFixed(2)}GB/h, full in ~${hoursToFull.toFixed(1)}h`,
        strong: hoursToFull < 6,
      });
    }
  }

  // Signal 3: peer-count decay
  if (peerDecay !== null && peerDecay < PEER_DECAY_WATCH && last.peer_count !== null) {
    const etaHours = last.peer_count / -peerDecay;
    signals.push({
      etaMinutes: Math.max(0, Math.round(etaHours * 60)),
      reason: `peers decaying ${Math.abs(peerDecay).toFixed(1)}/h (${last.peer_count} now)`,
      strong: last.peer_count < 10,
    });
  }

  if (signals.length === 0) return null;

  const etaCandidates = signals.map(s => s.etaMinutes).filter((e): e is number => e !== null);
  const etaMinutes = etaCandidates.length > 0 ? Math.min(...etaCandidates) : null;
  const strongCount = signals.filter(s => s.strong).length;
  const confidence: Forecast['confidence'] =
    signals.length >= 2 ? 'high' : strongCount >= 1 ? 'medium' : 'low';
  const level: Forecast['level'] =
    etaMinutes !== null && etaMinutes < PREDICTED_ETA_MINUTES ? 'predicted' : 'watch';

  return {
    level,
    etaMinutes,
    confidence,
    reasons: signals.map(s => s.reason),
    healthSlope,
    diskFillGbh,
    peerDecay,
  };
}

async function applyForecast(
  client: any,
  nodeId: string,
  nodeName: string,
  forecast: Forecast | null
): Promise<void> {
  // Open episode for this node (if any)
  const open = await client.query(
    `SELECT id, level, episode_id FROM skynet.stall_predictions
     WHERE node_id = $1 AND outcome IS NULL
     ORDER BY predicted_at DESC
     LIMIT 1`,
    [nodeId]
  );
  const openEpisode = open.rows[0] ?? null;

  if (!forecast) {
    // Signals cleared → close any open episode as recovered
    if (openEpisode) {
      await client.query(
        `UPDATE skynet.stall_predictions
         SET outcome = 'recovered', resolved_at = NOW()
         WHERE id = $1`,
        [openEpisode.id]
      );
      await client.query(
        `UPDATE skynet.alerts SET status = 'resolved', resolved_at = NOW()
         WHERE rule_type = 'stall_forecast' AND node_id = $1 AND status != 'resolved'`,
        [nodeId]
      );
    }
    return;
  }

  if (openEpisode) {
    // Same episode — update the forecast, alert only on escalation watch → predicted
    await client.query(
      `UPDATE skynet.stall_predictions
       SET level = $2, stall_eta_minutes = $3, confidence = $4, reasons = $5,
           health_slope_per_hour = $6, disk_fill_gb_per_hour = $7, peer_decay_per_hour = $8
       WHERE id = $1`,
      [
        openEpisode.id, forecast.level, forecast.etaMinutes, forecast.confidence,
        forecast.reasons, forecast.healthSlope, forecast.diskFillGbh, forecast.peerDecay,
      ]
    );

    if (openEpisode.level === 'watch' && forecast.level === 'predicted') {
      await client.query(
        `UPDATE skynet.alerts SET status = 'resolved', resolved_at = NOW()
         WHERE rule_type = 'stall_forecast' AND node_id = $1 AND status != 'resolved'`,
        [nodeId]
      );
      await fireForecastAlert(client, nodeId, nodeName, forecast);
    }
    return;
  }

  // New episode
  const episodeId = `stall-${nodeId.slice(0, 8)}-${Date.now()}`;
  await client.query(
    `INSERT INTO skynet.stall_predictions
       (node_id, episode_id, level, stall_eta_minutes, confidence, reasons,
        health_slope_per_hour, disk_fill_gb_per_hour, peer_decay_per_hour)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      nodeId, episodeId, forecast.level, forecast.etaMinutes, forecast.confidence,
      forecast.reasons, forecast.healthSlope, forecast.diskFillGbh, forecast.peerDecay,
    ]
  );
  await fireForecastAlert(client, nodeId, nodeName, forecast);
}

async function fireForecastAlert(
  client: any,
  nodeId: string,
  nodeName: string,
  forecast: Forecast
): Promise<void> {
  const etaText = forecast.etaMinutes !== null
    ? ` — stall ETA ~${forecast.etaMinutes >= 60
        ? `${(forecast.etaMinutes / 60).toFixed(1)}h`
        : `${forecast.etaMinutes}min`}`
    : '';
  await fireAlert(client, {
    ruleType: 'stall_forecast',
    nodeId,
    nodeName,
    severity: forecast.level === 'predicted' ? 'warning' : 'info',
    title: forecast.level === 'predicted'
      ? `Stall predicted on ${nodeName}${etaText}`
      : `Stall risk building on ${nodeName}`,
    message: `${forecast.reasons.join('; ')}${etaText} (confidence: ${forecast.confidence})`,
  });
}

// ─────────────────────────────────────────────────────────────
// Feedback loop — resolve open episodes against reality
// ─────────────────────────────────────────────────────────────

async function resolveEpisodes(client: any): Promise<void> {
  const open = await client.query(
    `SELECT p.id, p.node_id, p.predicted_at
     FROM skynet.stall_predictions p
     WHERE p.outcome IS NULL`
  );

  for (const ep of open.rows) {
    // Did the node actually stall? (block height unchanged over last 10 min)
    const stalled = await client.query(
      `SELECT 1 FROM (
         SELECT MIN(block_height) AS min_bh, MAX(block_height) AS max_bh, MAX(collected_at) AS last_seen
         FROM skynet.node_metrics
         WHERE node_id = $1 AND collected_at > NOW() - INTERVAL '10 minutes'
       ) w
       WHERE w.min_bh = w.max_bh
         AND w.last_seen > NOW() - INTERVAL '5 minutes'`,
      [ep.node_id]
    );

    if (stalled.rows.length > 0) {
      await client.query(
        `UPDATE skynet.stall_predictions
         SET outcome = 'stalled', stalled_at = NOW(), resolved_at = NOW()
         WHERE id = $1`,
        [ep.id]
      );
      continue;
    }

    // Episode too old without a stall → expired (false positive for stats)
    await client.query(
      `UPDATE skynet.stall_predictions
       SET outcome = 'expired', resolved_at = NOW()
       WHERE id = $1 AND predicted_at < NOW() - INTERVAL '${EPISODE_EXPIRY_HOURS} hours'`,
      [ep.id]
    );
  }
}

// ─────────────────────────────────────────────────────────────
// Scheduler
// ─────────────────────────────────────────────────────────────

let _forecasterInterval: NodeJS.Timeout | null = null;

export function startStallForecaster(intervalMs = 60_000): void {
  if (_forecasterInterval) return;
  setTimeout(() => {
    runStallForecaster().catch(err => console.error('[StallForecaster] initial run error:', err));
  }, 90_000);
  _forecasterInterval = setInterval(() => {
    runStallForecaster().catch(err => console.error('[StallForecaster] error:', err));
  }, intervalMs);
  console.log(`[StallForecaster] started, interval=${intervalMs}ms, predicted<${PREDICTED_ETA_MINUTES}min, window=${WINDOW_MINUTES}min`);
}

export function stopStallForecaster(): void {
  if (_forecasterInterval) {
    clearInterval(_forecasterInterval);
    _forecasterInterval = null;
  }
}
