/**
 * Resolved-alert notifications (#1160).
 *
 * The engine marks recovered alerts 'resolved' but never told any channel, so
 * the resolved variant of every template (and the email "RESOLVED" status)
 * was unreachable. resolveRecovered() calls notifyResolvedAlerts() with the
 * ids it just resolved. Fire-and-forget by contract: never throws.
 *
 * ALERT_NOTIFY_RESOLVED=false turns it off.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { deliverResolution } from '@/lib/alert-delivery';

export async function notifyResolvedAlerts(alertIds: number[]): Promise<void> {
  if (alertIds.length === 0 || process.env.ALERT_NOTIFY_RESOLVED === 'false') return;
  try {
    const res = await query(
      `SELECT id, node_id, node_name, severity, title, message, rule_type, triggered_at
         FROM skynet.alerts WHERE id = ANY($1::bigint[])`,
      [alertIds]
    );
    for (const row of res.rows) {
      await deliverResolution(
        {
          id: Number(row.id),
          node_id: row.node_id ?? '',
          type: row.rule_type ?? '',
          severity: row.severity,
          title: row.title,
          description: row.message ?? undefined,
          detected_at: new Date(row.triggered_at ?? Date.now()).toISOString(),
          status: 'resolved',
        },
        row.node_id ? { id: row.node_id, name: row.node_name ?? undefined } : undefined,
        'Condition recovered.'
      );
    }
  } catch (err) {
    logger.error(
      '[AlertResolution] resolved-alert notification failed',
      err instanceof Error ? err : new Error(String(err))
    );
  }
}
