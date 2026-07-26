/**
 * Foundation-to-operator network-wide broadcasts (EPIC #499).
 *
 * Pure, DB-free helpers shared by the API routes and tests:
 * - visibility-window logic (starts_at/ends_at vs now)
 * - severity ordering (banner renders highest severity first)
 * - payload validation (zod)
 * - HTML escaping for the Telegram driver (admin-authored, still escaped)
 */

import { z } from 'zod';

export type BroadcastSeverity = 'info' | 'warning' | 'critical';

export interface Broadcast {
  id: number;
  title: string;
  body: string;
  severity: BroadcastSeverity;
  link: string | null;
  starts_at: string | Date;
  ends_at: string | Date | null;
  created_by: string | null;
  created_at: string | Date;
}

/** Public shape returned by GET /api/v1/broadcasts/active. */
export interface ActiveBroadcast {
  id: number;
  title: string;
  body: string;
  severity: BroadcastSeverity;
  link: string | null;
  starts_at: string | Date;
  ends_at: string | Date | null;
}

export const BroadcastPayloadSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(4000),
  severity: z.enum(['info', 'warning', 'critical']).default('info'),
  link: z.string().trim().url().max(500).optional(),
  startsAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().nullable().optional(),
});

export type BroadcastPayload = z.infer<typeof BroadcastPayloadSchema>;

const SEVERITY_RANK: Record<BroadcastSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

/**
 * A broadcast is visible when `now` is at/after starts_at and strictly
 * before ends_at (null ends_at = no expiry). Unparseable timestamps are
 * treated as inactive — a broken row must not pin a banner to every page.
 */
export function isBroadcastActive(
  broadcast: Pick<Broadcast, 'starts_at' | 'ends_at'>,
  now: Date = new Date()
): boolean {
  const start = new Date(broadcast.starts_at).getTime();
  if (Number.isNaN(start)) return false;
  if (now.getTime() < start) return false;

  if (broadcast.ends_at !== null && broadcast.ends_at !== undefined) {
    const end = new Date(broadcast.ends_at).getTime();
    if (Number.isNaN(end)) return false;
    if (now.getTime() >= end) return false;
  }

  return true;
}

/** Filter + sort active broadcasts, highest severity first, newest first. */
export function selectActiveBroadcasts(
  broadcasts: Broadcast[],
  now: Date = new Date()
): Broadcast[] {
  return broadcasts
    .filter((b) => isBroadcastActive(b, now))
    .sort((a, b) => {
      const rankDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      if (rankDiff !== 0) return rankDiff;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
}

/**
 * Escape HTML for Telegram's parse_mode=HTML. Broadcast fields are
 * admin-authored but still treated as untrusted — a stray `<` would make
 * the Bot API reject the whole message.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
