/**
 * Expo push receipt checker (#1161). Send tickets only prove Expo accepted a
 * message; the receipt reports later failures such as DeviceNotRegistered.
 * Disabled (no-op) unless EXPO_ACCESS_TOKEN is set. Run by the default-off
 * PushReceipts job (JOB_PUSH_RECEIPTS_ENABLED).
 */
import { logger } from '@/lib/logger';
import {
  listDueTickets,
  deletePushTickets,
  deletePushTokens,
} from '@/lib/db/queries/push-devices';

const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const BATCH = 1000; // Expo's per-request limit
const MIN_AGE_MINUTES = 15;

export async function checkPushReceipts(): Promise<{ checked: number; pruned: number }> {
  const accessToken = process.env.EXPO_ACCESS_TOKEN;
  if (!accessToken) return { checked: 0, pruned: 0 };

  const tickets = await listDueTickets(MIN_AGE_MINUTES, BATCH * 5);
  const byId = new Map(tickets.map((t) => [t.ticketId, t.token]));
  const ids = [...byId.keys()];
  const done: string[] = [];
  const dead = new Set<string>();

  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    try {
      const res = await fetch(RECEIPTS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ ids: batch }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        logger.warn('[PushReceipts] getReceipts failed', { status: res.status });
        continue; // keep tickets, retry next run
      }
      const json = (await res.json()) as {
        data?: Record<string, { status?: string; message?: string; details?: { error?: string } }>;
      };
      for (const [id, receipt] of Object.entries(json.data ?? {})) {
        done.push(id);
        if (receipt.status === 'ok') continue;
        const err = receipt.details?.error;
        if (err === 'DeviceNotRegistered') {
          const token = byId.get(id);
          if (token) dead.add(token);
        } else {
          logger.warn('[PushReceipts] push error receipt', { error: err, message: receipt.message });
        }
      }
    } catch (err) {
      logger.warn('[PushReceipts] getReceipts threw', { message: err instanceof Error ? err.message : String(err) });
    }
  }

  await deletePushTokens([...dead]);
  await deletePushTickets(done);
  return { checked: done.length, pruned: dead.size };
}
