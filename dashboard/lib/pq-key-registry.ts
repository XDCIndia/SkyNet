/**
 * Reader for the masternode PQ role-key registry (a system contract in plain
 * storage). Pure functions: slot maths, record decode, per-role summary. The
 * RPC calls live in pq-status.ts. Layout, per (validator, role, record k):
 *   base = keccak256(keccak256(validatorWord ‖ roleWord) ‖ kWord)
 *   storage[base] = alg_id << 128 | valid_from_epoch << 64 | valid_to_epoch  (0 = empty)
 * The public key words follow at base+1…; only the header word is read here.
 * A record is valid in epoch e when valid_from_epoch <= e and
 * (valid_to_epoch == 0 or e < valid_to_epoch). The epoch is blockNumber / epochLength.
 */
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

export const REGISTRY_RECORDS = 2;

export interface KeyRegistryDecl {
  address: string;
  epochLength: number;
  /** Role names by index (0 = first). */
  roles: readonly string[];
  /** Roles every validator must hold for the layer to read as covered. */
  requiredRoles: readonly string[];
  /** alg_id -> key of SCHEMES. */
  algs: Record<number, string>;
}

export interface RoleRecord { alg: number; validFrom: bigint; validTo: bigint }

const word = (n: number | bigint): Uint8Array => hexToBytes(BigInt(n).toString(16).padStart(64, '0'));
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((a, b) => a + b.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };

/** 0x-prefixed storage slot of the header word of record k of (validator, roleIndex). */
export function recordSlot(validator: string, role: number, k: number): string {
  const v = hexToBytes(validator.replace(/^0x/, '').toLowerCase().padStart(64, '0'));
  return '0x' + bytesToHex(keccak_256(cat(keccak_256(cat(v, word(role))), word(k))));
}

/** Decode a header word; null when empty or not a 0x hex quantity. */
export function decodeHeader(hex: unknown): RoleRecord | null {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  const h = BigInt(hex);
  if (h === 0n) return null;
  const M = (1n << 64n) - 1n;
  return { alg: Number((h >> 128n) & 0xffffn), validFrom: (h >> 64n) & M, validTo: h & M };
}

export const validIn = (r: RoleRecord, epoch: number): boolean =>
  r.validFrom <= BigInt(epoch) && (r.validTo === 0n || BigInt(epoch) < r.validTo);

/** Validator addresses from a header `validators` field (20 B each); [] if malformed. */
export function parseValidators(hex: unknown, max = 64): string[] {
  if (typeof hex !== 'string' || !/^0x([0-9a-fA-F]{40})+$/.test(hex)) return [];
  return (hex.slice(2).match(/.{40}/g) ?? []).slice(0, max).map((a) => '0x' + a.toLowerCase());
}

export interface RegistryMeasure {
  blockNumber: number;
  epoch: number;
  validators: number;
  /** Active keys per role name, counted per validator (one validator = at most one). */
  perRole: Record<string, number>;
  /** Active keys by alg_id across all roles. */
  byAlg: Record<number, number>;
  total: number;
  /** Validators holding an active key in every required role. */
  covered: number;
  required: readonly string[];
  /** Epoch-switch block the validator list was read from (found by round). */
  validatorsFromBlock?: number;
  /** Start round of the epoch that block opens. */
  epochStartRound?: number;
}

/** records[v][role][k] -> header record (or null). */
export function summarizeRegistry(
  decl: KeyRegistryDecl, blockNumber: number, validators: number, records: (RoleRecord | null)[][][],
  /** XDPoS V2 epoch number (round / epochLength). Defaults to blockNumber / epochLength, which drifts once rounds time out. */
  epochNumber?: number,
): RegistryMeasure {
  const epoch = epochNumber ?? Math.floor(blockNumber / decl.epochLength);
  const perRole: Record<string, number> = Object.fromEntries(decl.roles.map((r) => [r, 0]));
  const byAlg: Record<number, number> = {};
  let total = 0; let covered = 0;
  for (const v of records) {
    let all = true;
    decl.roles.forEach((name, ri) => {
      const active = (v[ri] ?? []).find((r): r is RoleRecord => !!r && validIn(r, epoch));
      if (active) { perRole[name]! += 1; byAlg[active.alg] = (byAlg[active.alg] ?? 0) + 1; total += 1; }
      else if (decl.requiredRoles.includes(name)) all = false;
    });
    if (all) covered += 1;
  }
  return { blockNumber, epoch, validators, perRole, byAlg, total, covered, required: decl.requiredRoles };
}
