import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse } from '@/lib/auth';

async function evaluateRules() {
  const results: Array<{ rule: string; newAlerts: number; skipped: number }> = [];

  // #219 — schema uses is_active + condition_type, not enabled + rule_type.
  const rules = await query(`
    SELECT * FROM skynet.alert_rules
    WHERE is_active = true AND condition_type IS NOT NULL
  `);

  for (const rule of rules.rows) {
    let matchingNodes: { rows: Array<{ id: string; name: string }> } = { rows: [] };
    let newAlerts = 0;
    let skipped = 0;

    try {
      switch (rule.condition_type) {
        case 'node_offline': {
          // #226 — coerce to safe integer; skip rule if invalid to prevent SQL injection
          const minutes = Number.parseInt(String(rule.threshold_value ?? '5'), 10);
          if (!Number.isFinite(minutes) || minutes < 0) continue;
          // Nodes with no heartbeat for N minutes
          matchingNodes = await query(`
            SELECT DISTINCT n.id, n.name
            FROM skynet.nodes n
            WHERE n.is_active = true
              AND (
                n.last_heartbeat IS NULL
                OR n.last_heartbeat < NOW() - ($1 || ' minutes')::interval
              )
          `, [minutes]);
          break;
        }

        case 'sync_behind': {
          // #226 — coerce to safe integer; skip rule if invalid
          const minutes = Number.parseInt(String(rule.threshold_value ?? '10'), 10);
          if (!Number.isFinite(minutes) || minutes < 0) continue;
          // Block height unchanged for N minutes — look at last 2 metrics
          matchingNodes = await query(`
            SELECT n.id, n.name
            FROM skynet.nodes n
            WHERE n.is_active = true
              AND EXISTS (
                SELECT 1 FROM (
                  SELECT block_height, collected_at
                  FROM skynet.node_metrics
                  WHERE node_id = n.id
                  ORDER BY collected_at DESC
                  LIMIT 2
                ) recent
                GROUP BY 1
                HAVING COUNT(*) >= 2 AND MIN(collected_at) < NOW() - ($1 || ' minutes')::interval
                  AND MIN(block_height) = MAX(block_height)
              )
          `, [minutes]);
          break;
        }

        case 'peer_count': {
          // #226 — coerce to safe integer; skip rule if invalid
          const threshold = Number.parseInt(String(rule.threshold_value ?? '2'), 10);
          if (!Number.isFinite(threshold) || threshold < 0) continue;
          matchingNodes = await query(`
            SELECT DISTINCT n.id, n.name
            FROM skynet.nodes n
            JOIN LATERAL (
              SELECT peer_count FROM skynet.node_metrics
              WHERE node_id = n.id
              ORDER BY collected_at DESC
              LIMIT 1
            ) m ON true
            WHERE n.is_active = true
              AND m.peer_count < $1
              AND EXISTS (
                SELECT 1 FROM skynet.node_metrics
                WHERE node_id = n.id AND collected_at > NOW() - INTERVAL '5 minutes'
              )
          `, [threshold]);
          break;
        }

        case 'disk_usage': {
          // #226 — coerce to safe integer; skip rule if invalid
          const threshold = Number.parseInt(String(rule.threshold_value ?? '90'), 10);
          if (!Number.isFinite(threshold) || threshold < 0) continue;
          matchingNodes = await query(`
            SELECT DISTINCT n.id, n.name
            FROM skynet.nodes n
            JOIN LATERAL (
              SELECT disk_percent FROM skynet.node_metrics
              WHERE node_id = n.id
              ORDER BY collected_at DESC
              LIMIT 1
            ) m ON true
            WHERE n.is_active = true
              AND m.disk_percent > $1
              AND EXISTS (
                SELECT 1 FROM skynet.node_metrics
                WHERE node_id = n.id AND collected_at > NOW() - INTERVAL '5 minutes'
              )
          `, [threshold]);
          break;
        }

        case 'cpu_usage': {
          // #226 — coerce to safe integer; skip rule if invalid
          const threshold = Number.parseInt(String(rule.threshold_value ?? '95'), 10);
          if (!Number.isFinite(threshold) || threshold < 0) continue;
          matchingNodes = await query(`
            SELECT DISTINCT n.id, n.name
            FROM skynet.nodes n
            JOIN LATERAL (
              SELECT cpu_percent FROM skynet.node_metrics
              WHERE node_id = n.id
              ORDER BY collected_at DESC
              LIMIT 1
            ) m ON true
            WHERE n.is_active = true
              AND m.cpu_percent > $1
              AND EXISTS (
                SELECT 1 FROM skynet.node_metrics
                WHERE node_id = n.id AND collected_at > NOW() - INTERVAL '5 minutes'
              )
          `, [threshold]);
          break;
        }

        default:
          continue;
      }
    } catch (err) {
      console.error(`Alert evaluation error for rule ${rule.id} (${rule.condition_type}):`, err);
      continue;
    }

    // Create alerts (with cooldown check)
    for (const node of matchingNodes.rows) {
      // #226 — coerce cooldown to safe integer to prevent SQL injection
      const cooldown = Number.parseInt(String(rule.cooldown_minutes ?? '30'), 10);
      const safeCooldown = Number.isFinite(cooldown) && cooldown >= 0 ? cooldown : 30;
      const recent = await query(`
        SELECT id FROM skynet.alerts
        WHERE rule_id = $1 AND node_id = $2
          AND status != 'resolved'
          AND triggered_at > NOW() - ($3 || ' minutes')::interval
      `, [rule.id, node.id, safeCooldown]);

      if (recent.rows.length === 0) {
        await query(`
          INSERT INTO skynet.alerts (rule_id, node_id, node_name, severity, title, message)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [
          rule.id,
          node.id,
          node.name,
          rule.severity || 'warning',
          `${rule.name || rule.condition_type}: ${node.name}`,
          `${rule.condition_type} threshold (${rule.threshold_value}) breached on node ${node.name}`,
        ]);
        newAlerts++;
      } else {
        skipped++;
      }
    }

    results.push({ rule: rule.name || rule.condition_type, newAlerts, skipped });
  }

  return results;
}

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/alerts/evaluate
 * Trigger alert rule evaluation (can be called by heartbeat/cron)
 * Requires authentication (#232): unauthenticated access allowed arbitrary
 * rule evaluation trigger and used a hardcoded leaked DB password as fallback.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const results = await evaluateRules();
  const totalNew = results.reduce((sum, r) => sum + r.newAlerts, 0);

  return NextResponse.json({
    success: true,
    data: {
      evaluated: results.length,
      totalNewAlerts: totalNew,
      results,
    },
  });
}

/**
 * GET /api/v1/alerts/evaluate
 * Alias of POST for cron/heartbeat compatibility.
 * Requires authentication (#232).
 */
async function getHandler(request: NextRequest) {
  return postHandler(request);
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
