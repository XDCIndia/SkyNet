/**
 * Masternode ownership claim by signed message (#1157).
 *
 * Flow: challenge (random nonce, 10-minute expiry) -> operator signs the
 * message with EIP-191 personal_sign -> server recovers the signer and
 * accepts only if it equals the masternode owner (read from the 0x88
 * validator contract, never from the request) or the coinbase address itself.
 * The nonce is burned atomically on acceptance, so a replay fails. Identity
 * edits by non-master keys are gated on a stored claim (see identity route).
 *
 * Degradation: when migration 270 is not applied every function throws a
 * ClaimStorageUnavailableError; callers answer 503. An unverified identity is
 * never trusted — a missing table means "no claim".
 */

import { randomBytes } from 'crypto';
import { queryOne } from './db';
import { fetchCandidateOwner } from './masternode';
import { getRpcUrl } from './rpc';
import { recoverPersonalSigner } from './secp256k1-recover';

export const CLAIM_TTL_MS = 10 * 60 * 1000;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export class ClaimStorageUnavailableError extends Error {}

export interface ClaimChallenge {
  nonce: string;
  message: string;
  expiresAt: string;
}

export interface VerifiedClaim {
  address: string;
  signer: string;
  operatorId: string | null;
  verifiedAt: string;
}

export type ClaimResult =
  | { ok: true; claim: VerifiedClaim }
  | { ok: false; status: number; error: string };

export function normalizeAddress(address: string): string {
  return address.toLowerCase().replace(/^xdc/, '0x');
}

/** Deterministic challenge text; rebuilt server-side from the stored row. */
export function buildClaimMessage(address: string, nonce: string, expiresAt: Date): string {
  return `skynet-claim:${nonce}\naddress:${normalizeAddress(address)}\nexpires:${expiresAt.toISOString()}`;
}

function wrapStorage<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((error) => {
    if ((error as { code?: string })?.code === '42P01') {
      throw new ClaimStorageUnavailableError('Claim storage unavailable - migration 270 not applied');
    }
    throw error;
  });
}

export async function createClaimChallenge(
  address: string,
  operatorId: string | null,
  now: Date = new Date(),
): Promise<ClaimChallenge> {
  const addr = normalizeAddress(address);
  const nonce = randomBytes(16).toString('hex');
  const expires = new Date(now.getTime() + CLAIM_TTL_MS);
  await wrapStorage(() =>
    queryOne(
      `INSERT INTO skynet.masternode_claim_challenges (nonce, address, operator_id, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [nonce, addr, operatorId, expires.toISOString()],
    ),
  );
  return { nonce, message: buildClaimMessage(addr, nonce, expires), expiresAt: expires.toISOString() };
}

interface ChallengeRow {
  nonce: string;
  address: string;
  expires_at: string | Date;
  used_at: string | Date | null;
}

/** Owner address from the 0x88 validator contract; null when unreadable. */
async function readOwner(address: string): Promise<string | null> {
  try {
    const owner = (await fetchCandidateOwner(getRpcUrl(), address)).toLowerCase();
    return /^0x[0-9a-f]{40}$/.test(owner) && owner !== ZERO_ADDRESS ? owner : null;
  } catch {
    return null;
  }
}

export async function verifyClaim(
  address: string,
  nonce: string,
  signature: string,
  operatorId: string | null,
  now: Date = new Date(),
): Promise<ClaimResult> {
  const addr = normalizeAddress(address);
  const challenge = await wrapStorage(() =>
    queryOne<ChallengeRow>(
      `SELECT nonce, address, expires_at, used_at
         FROM skynet.masternode_claim_challenges WHERE nonce = $1`,
      [nonce],
    ),
  );
  if (!challenge || challenge.address !== addr) {
    return { ok: false, status: 400, error: 'Unknown challenge nonce for this address' };
  }
  if (challenge.used_at) return { ok: false, status: 409, error: 'Challenge nonce already used' };
  const expires = new Date(challenge.expires_at);
  if (expires.getTime() <= now.getTime()) {
    return { ok: false, status: 410, error: 'Challenge nonce expired' };
  }

  const signer = recoverPersonalSigner(buildClaimMessage(addr, nonce, expires), signature);
  if (!signer) return { ok: false, status: 400, error: 'Malformed or unrecoverable signature' };

  // Trust boundary: the owner comes from the chain, never from the request.
  const owner = await readOwner(addr);
  if (signer !== addr && signer !== owner) {
    return {
      ok: false,
      status: 403,
      error: owner
        ? 'Signer is neither the masternode owner nor the coinbase address'
        : 'Signer is not the coinbase address and the owner could not be read from the validator contract',
    };
  }

  // Burn the nonce atomically; a concurrent or replayed request gets no row.
  const burned = await wrapStorage(() =>
    queryOne(
      `UPDATE skynet.masternode_claim_challenges SET used_at = NOW()
        WHERE nonce = $1 AND used_at IS NULL AND expires_at > $2
        RETURNING nonce`,
      [nonce, now.toISOString()],
    ),
  );
  if (!burned) return { ok: false, status: 409, error: 'Challenge nonce already used' };

  const row = await wrapStorage(() =>
    queryOne<{ verified_at: string | Date }>(
      `INSERT INTO skynet.masternode_claims (address, operator_id, signer, nonce, verified_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (address) DO UPDATE SET
         operator_id = EXCLUDED.operator_id, signer = EXCLUDED.signer,
         nonce = EXCLUDED.nonce, verified_at = NOW()
       RETURNING verified_at`,
      [addr, operatorId, signer, nonce],
    ),
  );
  return {
    ok: true,
    claim: {
      address: addr,
      signer,
      operatorId,
      verifiedAt: new Date(row?.verified_at ?? now).toISOString(),
    },
  };
}

/** The stored verified claim for an address, or null (also when unmigrated). */
export async function getClaim(address: string): Promise<VerifiedClaim | null> {
  try {
    const row = await queryOne<{
      address: string;
      signer: string;
      operator_id: string | null;
      verified_at: string | Date;
    }>(
      `SELECT address, signer, operator_id, verified_at
         FROM skynet.masternode_claims WHERE address = $1`,
      [normalizeAddress(address)],
    );
    return row
      ? {
          address: row.address,
          signer: row.signer,
          operatorId: row.operator_id,
          verifiedAt: new Date(row.verified_at).toISOString(),
        }
      : null;
  } catch (error) {
    if ((error as { code?: string })?.code === '42P01') return null;
    throw error;
  }
}
