import cron from 'node-cron';
import { query } from './db';
import { executeUpgradePlan } from './upgrade-planner';

let schedulerStarted = false;

export function startUpgradeScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;

  cron.schedule('* * * * *', async () => {
    try {
      const duePlans = await query(
        `SELECT id
         FROM skynet.upgrade_plans
         WHERE status = 'planned'
           AND scheduled_at IS NOT NULL
           AND scheduled_at <= NOW()`,
        []
      );

      for (const row of duePlans.rows) {
        try {
          await executeUpgradePlan(row.id, 'scheduler');
          console.log(`[scheduler] Auto-executed upgrade plan ${row.id}`);
        } catch (err: any) {
          console.error(`[scheduler] Failed to auto-execute plan ${row.id}:`, err.message);
        }
      }
    } catch (err) {
      console.error('[scheduler] Error checking scheduled plans:', err);
    }
  });

  console.log('[scheduler] Upgrade scheduler started (runs every minute)');
}
