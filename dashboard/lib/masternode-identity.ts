/**
 * Masternode identity registry + voter/delegation breakdown (Issue #698).
 *
 * Two concerns:
 *
 * 1. Identity registry (migration 150): operator-registered metadata —
 *    moniker, avatar URL, website, contact — keyed by coinbase address.
 *    Self-service registration always lands unverified; `verified` is only
 *    set by a master API key holder (see the identity API route).
 *
 * 2. Voter/delegation breakdown: splits a masternode's total stake into the
 *    operator's own stake (the owner address appearing in the voter set, or
 *    the residual when it does not) vs delegated stake from other voters,
 *    and persists one per-epoch snapshot to skynet.masternode_stake_history
 *    so stake-change history survives and can be charted.
 *
 * Degradation contract (mirrors lib/reward-ledger.ts): DB failures caused by
 * a missing migration 150 (undefined table, SQLSTATE 42P01) return null so
 * API callers can answer with `persisted: false` instead of a 500.
 */

import { queryAll, queryOne } from './db';
import { logger } from './logger';

export const MAX_MONIKER_LENGTH = 64;
export const MAX_URL_LENGTH = 255;
export const MAX_CONTACT_LENGTH = 255;

export interface MasternodeIdentity {
  address: string; // 0x-prefixed lowercase
  moniker: string;
  avatarUrl: string | null;
  website: string | null;
  contact: string | null;
  verified: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface IdentityInput {
  moniker?: unknown;
  avatarUrl?: unknown;
  website?: unknown;
  contact?: unknown;
}

export interface IdentityValidationResult {
  valid: boolean;
  error?: string;
  value?: Pick<MasternodeIdentity, 'moniker' | 'avatarUrl' | 'website' | 'contact'>;
}

/** Normalize a 0x/xdc address to lowercase 0x-prefixed form. */
export function normalizeAddress(address: string): string {
  return address.toLowerCase().replace(/^xdc/, '0x');
}

function optionalString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') return undefined as unknown as null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validate operator-supplied identity fields. Moniker is required; avatar
 * and website must be http(s) URLs when present; empty strings are treated
 * as "clear this field" (stored as NULL).
 */
export function validateIdentityInput(input: IdentityInput): IdentityValidationResult {
  if (input == null || typeof input !== 'object') {
    return { valid: false, error: 'Request body must be an object' };
  }

  const moniker = optionalString(input.moniker);
  if (moniker === undefined || moniker == null) {
    return { valid: false, error: 'moniker is required' };
  }
  if (moniker.length > MAX_MONIKER_LENGTH) {
    return { valid: false, error: `moniker must be at most ${MAX_MONIKER_LENGTH} characters` };
  }

  const avatarUrl = optionalString(input.avatarUrl);
  if (avatarUrl === undefined) return { valid: false, error: 'avatarUrl must be a string' };
  if (avatarUrl != null) {
    if (avatarUrl.length > MAX_URL_LENGTH) {
      return { valid: false, error: `avatarUrl must be at most ${MAX_URL_LENGTH} characters` };
    }
    if (!isHttpUrl(avatarUrl)) {
      return { valid: false, error: 'avatarUrl must be an http(s) URL' };
    }
  }

  const website = optionalString(input.website);
  if (website === undefined) return { valid: false, error: 'website must be a string' };
  if (website != null) {
    if (website.length > MAX_URL_LENGTH) {
      return { valid: false, error: `website must be at most ${MAX_URL_LENGTH} characters` };
    }
    if (!isHttpUrl(website)) {
      return { valid: false, error: 'website must be an http(s) URL' };
    }
  }

  const contact = optionalString(input.contact);
  if (contact === undefined) return { valid: false, error: 'contact must be a string' };
  if (contact != null && contact.length > MAX_CONTACT_LENGTH) {
    return { valid: false, error: `contact must be at most ${MAX_CONTACT_LENGTH} characters` };
  }

  return { valid: true, value: { moniker, avatarUrl, website, contact } };
}

// ---------------------------------------------------------------------------
// Voter/delegation breakdown (pure — unit-testable)
// ---------------------------------------------------------------------------

export interface VoterStake {
  address: string; // 0x-prefixed
  stake: string; // formatted XDC, may contain commas
}

export interface StakeBreakdown {
  totalStake: number;
  selfStake: number;
  delegatedStake: number;
  selfStakePercent: number;
  delegatedStakePercent: number;
  voterCount: number;
  delegatedVoterCount: number;
  /** true when the owner appears in the voter set (self stake read directly) */
  selfIsVoter: boolean;
}

/** Parse a formatted XDC amount ("10,000,000.00") to a number. */
export function parseXdcAmount(stake: string | undefined | null): number {
  if (!stake) return 0;
  const parsed = parseFloat(stake.replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Split total stake into self vs delegated.
 *
 * On XDC the candidate owner's own deposit shows up as a vote from the owner
 * address, so when the owner is in the voter set that entry is the self
 * stake and every other voter is delegated. When the owner is not in the
 * voter set (edge case: owner voted for someone else), self stake is the
 * residual total minus the sum of all voter stakes, clamped at zero.
 */
export function computeStakeBreakdown(
  totalStake: string | undefined | null,
  owner: string | undefined | null,
  voters: VoterStake[],
): StakeBreakdown {
  const total = parseXdcAmount(totalStake);
  const ownerNorm = owner ? normalizeAddress(owner) : null;

  let self = 0;
  let delegated = 0;
  let delegatedVoterCount = 0;
  let selfIsVoter = false;

  for (const voter of voters) {
    const stake = parseXdcAmount(voter.stake);
    if (ownerNorm && normalizeAddress(voter.address) === ownerNorm) {
      self += stake;
      selfIsVoter = true;
    } else {
      delegated += stake;
      delegatedVoterCount += 1;
    }
  }

  if (!selfIsVoter) {
    self = Math.max(total - delegated, 0);
  }

  return {
    totalStake: total,
    selfStake: self,
    delegatedStake: delegated,
    selfStakePercent: total > 0 ? (self / total) * 100 : 0,
    delegatedStakePercent: total > 0 ? (delegated / total) * 100 : 0,
    voterCount: voters.length,
    delegatedVoterCount,
    selfIsVoter,
  };
}

export interface StakeHistoryPoint {
  epoch: number;
  totalStakeXdc: string;
  selfStakeXdc: string;
  delegatedStakeXdc: string;
  voterCount: number;
  recordedAt?: string;
}

/**
 * Attach per-epoch change deltas to a newest-first history list. The most
 * recent point's delta compares against the next older point; the oldest
 * point has a null delta.
 */
export function withStakeDeltas(
  history: StakeHistoryPoint[],
): (StakeHistoryPoint & { changeXdc: number | null })[] {
  return history.map((point, i) => {
    const older = history[i + 1];
    if (!older) return { ...point, changeXdc: null };
    const change = parseXdcAmount(point.totalStakeXdc) - parseXdcAmount(older.totalStakeXdc);
    return { ...point, changeXdc: Number(change.toFixed(2)) };
  });
}

// ---------------------------------------------------------------------------
// Persistence (migration 150)
// ---------------------------------------------------------------------------

interface IdentityRow {
  address: string;
  moniker: string;
  avatar_url: string | null;
  website: string | null;
  contact: string | null;
  verified: boolean;
  created_at: string;
  updated_at: string;
}

function rowToIdentity(r: IdentityRow): MasternodeIdentity {
  return {
    address: r.address,
    moniker: r.moniker,
    avatarUrl: r.avatar_url,
    website: r.website,
    contact: r.contact,
    verified: r.verified,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/**
 * Probe whether migration 150 has been applied. Used by API routes to set
 * the `persisted` degradation flag — the read/write helpers deliberately
 * swallow undefined-table errors and cannot distinguish "no identity" from
 * "no table" on their own.
 */
export async function identityRegistryAvailable(): Promise<boolean> {
  try {
    const row = await queryOne<{ reg: string | null }>(
      `SELECT to_regclass('skynet.masternode_identities') AS reg`,
    );
    return row?.reg != null;
  } catch {
    return false;
  }
}

/** Same probe for the stake-history table (both ship in migration 150). */
export async function stakeHistoryAvailable(): Promise<boolean> {
  try {
    const row = await queryOne<{ reg: string | null }>(
      `SELECT to_regclass('skynet.masternode_stake_history') AS reg`,
    );
    return row?.reg != null;
  } catch {
    return false;
  }
}

/**
 * Fetch the registered identity for a masternode. Returns null when no
 * identity is registered OR when migration 150 has not been applied yet —
 * callers cannot distinguish, which is fine for display purposes.
 */
export async function getIdentity(address: string): Promise<MasternodeIdentity | null> {
  try {
    const row = await queryOne<IdentityRow>(
      `SELECT address, moniker, avatar_url, website, contact, verified, created_at, updated_at
         FROM skynet.masternode_identities
        WHERE address = $1`,
      [normalizeAddress(address)],
    );
    return row ? rowToIdentity(row) : null;
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeIdentity] Table unavailable (migration 150?)', {
      error: (error as Error).message,
    });
    return null;
  }
}

/**
 * Register or update an identity. `verified` is honored only when the
 * caller passes `allowVerify: true` (master API key). On re-registration an
 * existing verification survives only when the contact is unchanged; a
 * changed contact must be re-verified.
 *
 * Returns the stored identity, or null when persistence is unavailable.
 */
export async function upsertIdentity(
  address: string,
  input: Pick<MasternodeIdentity, 'moniker' | 'avatarUrl' | 'website' | 'contact'>,
  options: { verified?: boolean; allowVerify?: boolean } = {},
): Promise<MasternodeIdentity | null> {
  const verified = options.allowVerify === true && options.verified === true;
  try {
    const row = await queryOne<IdentityRow>(
      `INSERT INTO skynet.masternode_identities
         (address, moniker, avatar_url, website, contact, verified)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (address) DO UPDATE SET
         moniker    = EXCLUDED.moniker,
         avatar_url = EXCLUDED.avatar_url,
         website    = EXCLUDED.website,
         contact    = EXCLUDED.contact,
         -- Verification survives re-registration only when the contact did
         -- not change; a changed contact must be re-verified.
         verified   = CASE
           WHEN $6 THEN TRUE
           WHEN skynet.masternode_identities.contact IS NOT DISTINCT FROM EXCLUDED.contact
             THEN skynet.masternode_identities.verified
           ELSE FALSE
         END,
         updated_at = NOW()
       RETURNING address, moniker, avatar_url, website, contact, verified, created_at, updated_at`,
      [
        normalizeAddress(address),
        input.moniker,
        input.avatarUrl,
        input.website,
        input.contact,
        verified,
      ],
    );
    return row ? rowToIdentity(row) : null;
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeIdentity] Table unavailable (migration 150?)', {
      error: (error as Error).message,
    });
    return null;
  }
}

/**
 * Record one per-epoch stake snapshot. Idempotent via the (address, epoch)
 * unique key — re-recordings for the same epoch update the figures (chain
 * data for an in-progress epoch can still move). Returns false when
 * persistence is unavailable.
 */
export async function recordStakeSnapshot(
  address: string,
  epoch: number,
  breakdown: StakeBreakdown,
): Promise<boolean> {
  try {
    await queryAll(
      `INSERT INTO skynet.masternode_stake_history
         (address, epoch, total_stake_xdc, self_stake_xdc, delegated_stake_xdc, voter_count)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ON CONSTRAINT masternode_stake_history_unique DO UPDATE SET
         total_stake_xdc     = EXCLUDED.total_stake_xdc,
         self_stake_xdc      = EXCLUDED.self_stake_xdc,
         delegated_stake_xdc = EXCLUDED.delegated_stake_xdc,
         voter_count         = EXCLUDED.voter_count`,
      [
        normalizeAddress(address),
        epoch,
        breakdown.totalStake.toFixed(2),
        breakdown.selfStake.toFixed(2),
        breakdown.delegatedStake.toFixed(2),
        breakdown.voterCount,
      ],
    );
    return true;
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeIdentity] Stake history table unavailable (migration 150?)', {
      error: (error as Error).message,
    });
    return false;
  }
}

interface StakeHistoryRow {
  epoch: number;
  total_stake_xdc: string;
  self_stake_xdc: string;
  delegated_stake_xdc: string;
  voter_count: number;
  recorded_at: string;
}

/**
 * List recorded stake snapshots for an address, newest epoch first. Returns
 * null when migration 150 has not been applied yet so callers can answer
 * with `persisted: false`.
 */
export async function listStakeHistory(
  address: string,
  limit = 30,
): Promise<StakeHistoryPoint[] | null> {
  try {
    const rows = await queryAll<StakeHistoryRow>(
      `SELECT epoch, total_stake_xdc, self_stake_xdc, delegated_stake_xdc, voter_count, recorded_at
         FROM skynet.masternode_stake_history
        WHERE address = $1
        ORDER BY epoch DESC
        LIMIT $2`,
      [normalizeAddress(address), limit],
    );
    return rows.map((r) => ({
      epoch: r.epoch,
      totalStakeXdc: r.total_stake_xdc,
      selfStakeXdc: r.self_stake_xdc,
      delegatedStakeXdc: r.delegated_stake_xdc,
      voterCount: r.voter_count,
      recordedAt: r.recorded_at,
    }));
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeIdentity] Stake history table unavailable (migration 150?)', {
      error: (error as Error).message,
    });
    return null;
  }
}
