/** SQL for the public report-unsubscribe route (#1168). */

import { query } from '@/lib/db';

/** Email address of a subscription, or null when it does not exist. */
export async function findSubscriptionEmail(id: number): Promise<string | null> {
  const res = await query(
    `SELECT email FROM skynet.operator_report_subscriptions WHERE id = $1`,
    [id]
  );
  return res.rows[0]?.email ?? null;
}

/**
 * Disable exactly one subscription. Idempotent: an already-disabled row still
 * counts as success. Returns false only when the row does not exist.
 */
export async function disableSubscription(id: number): Promise<boolean> {
  await query(
    `UPDATE skynet.operator_report_subscriptions
        SET enabled = FALSE, updated_at = NOW()
      WHERE id = $1 AND enabled`,
    [id]
  );
  return (await findSubscriptionEmail(id)) !== null;
}
