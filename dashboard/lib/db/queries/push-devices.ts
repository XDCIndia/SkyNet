/** SQL for Expo push device tokens (#1161). */

import crypto from 'crypto';
import { query } from '@/lib/db';

/** Stable per-user key: RBAC email, else a hash of the Bearer credential. */
export function pushOwnerKey(rbacEmail: string | undefined, bearer: string): string {
  if (rbacEmail) return `user:${rbacEmail.toLowerCase()}`;
  return `key:${crypto.createHash('sha256').update(bearer).digest('hex').slice(0, 16)}`;
}

/** Register (or move to this owner) a token. */
export async function upsertPushDevice(owner: string, token: string, platform: string): Promise<void> {
  await query(
    `INSERT INTO skynet.push_devices (owner, token, platform)
     VALUES ($1, $2, $3)
     ON CONFLICT (token) DO UPDATE
       SET owner = EXCLUDED.owner, platform = EXCLUDED.platform, last_seen_at = NOW()`,
    [owner, token, platform]
  );
}

/** Delete one of the owner's tokens; true when a row was removed. */
export async function deletePushDevice(owner: string, token: string): Promise<boolean> {
  const res = await query(
    `DELETE FROM skynet.push_devices WHERE owner = $1 AND token = $2`,
    [owner, token]
  );
  return (res.rowCount ?? 0) > 0;
}

export async function listPushTokens(owner?: string): Promise<string[]> {
  const res = owner
    ? await query(`SELECT token FROM skynet.push_devices WHERE owner = $1`, [owner])
    : await query(`SELECT token FROM skynet.push_devices`);
  return res.rows.map((r: { token: string }) => r.token);
}

/** Prune tokens Expo reported as DeviceNotRegistered. */
export async function deletePushTokens(tokens: string[]): Promise<void> {
  if (tokens.length === 0) return;
  await query(`DELETE FROM skynet.push_devices WHERE token = ANY($1::text[])`, [tokens]);
}

export interface PushTicket {
  ticketId: string;
  token: string;
}

/** Remember Expo send tickets so receipts can be checked later. */
export async function savePushTickets(tickets: PushTicket[]): Promise<void> {
  if (tickets.length === 0) return;
  await query(
    `INSERT INTO skynet.push_tickets (ticket_id, token)
     SELECT * FROM unnest($1::text[], $2::text[])
     ON CONFLICT (ticket_id) DO NOTHING`,
    [tickets.map((t) => t.ticketId), tickets.map((t) => t.token)]
  );
}

/** Tickets at least `minAgeMinutes` old (Expo needs ~15 min), oldest first. Drops tickets older than 24h. */
export async function listDueTickets(minAgeMinutes: number, limit: number): Promise<PushTicket[]> {
  await query(`DELETE FROM skynet.push_tickets WHERE created_at < NOW() - INTERVAL '24 hours'`);
  const res = await query(
    `SELECT ticket_id, token FROM skynet.push_tickets
      WHERE created_at <= NOW() - ($1::int * INTERVAL '1 minute')
      ORDER BY created_at LIMIT $2`,
    [minAgeMinutes, limit]
  );
  return res.rows.map((r: { ticket_id: string; token: string }) => ({ ticketId: r.ticket_id, token: r.token }));
}

export async function deletePushTickets(ticketIds: string[]): Promise<void> {
  if (ticketIds.length === 0) return;
  await query(`DELETE FROM skynet.push_tickets WHERE ticket_id = ANY($1::text[])`, [ticketIds]);
}
