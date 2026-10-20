/**
 * Operator utility conversions (#1131). Pure — BigInt only for amounts, no
 * floats, no transaction building.
 */

import { keccak256Hex } from './keccak256';

const ADDR_RE = /^(0x|xdc)([0-9a-fA-F]{40})$/;

/** EIP-55 mixed-case checksum of a 40-hex body (no prefix). */
function checksumBody(bodyLower: string): string {
  const hash = keccak256Hex(new TextEncoder().encode(bodyLower));
  let out = '';
  for (let i = 0; i < bodyLower.length; i++) {
    const c = bodyLower[i]!;
    out += parseInt(hash[i]!, 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

export interface NormalizedAddress {
  /** 0x + EIP-55 checksummed body. */
  hex: string;
  /** xdc + the same checksummed body. */
  xdc: string;
  /** false when the input was mixed-case and its checksum did not match. */
  checksumValid: boolean;
}

/**
 * Accepts 0x/xdc (case-insensitive prefix). Mixed-case bodies are verified
 * against EIP-55; all-lower or all-upper bodies carry no checksum and pass.
 * Returns null for anything that is not a 20-byte address.
 */
export function normalizeAddress(input: string): NormalizedAddress | null {
  const m = ADDR_RE.exec(input.trim().replace(/^(0X|XDC)/, (p) => p.toLowerCase()));
  if (!m) return null;
  const body = m[2]!;
  const body_ = checksumBody(body.toLowerCase());
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  return { hex: `0x${body_}`, xdc: `xdc${body_}`, checksumValid: !mixed || body === body_ };
}

const WEI_PER_XDC = 10n ** 18n;
const WEI_PER_GWEI = 10n ** 9n;

function formatUnits(wei: bigint, unit: bigint, decimals: number): string {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const whole = abs / unit;
  const frac = (abs % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

function parseUnits(value: string, unit: bigint, decimals: number): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m || (m[2]?.length ?? 0) > decimals) return null;
  return BigInt(m[1]!) * unit + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0');
}

export const weiToXdc = (wei: bigint): string => formatUnits(wei, WEI_PER_XDC, 18);
export const weiToGwei = (wei: bigint): string => formatUnits(wei, WEI_PER_GWEI, 9);
/** Decimal XDC string -> wei; null when malformed or more than 18 decimals. */
export const xdcToWei = (xdc: string): bigint | null => parseUnits(xdc, WEI_PER_XDC, 18);
export const gweiToWei = (gwei: string): bigint | null => parseUnits(gwei, WEI_PER_GWEI, 9);

export type BlockByTime =
  | { status: 'found'; number: number; timestamp: number; beyondLatest: boolean }
  | { status: 'before_range'; earliestTimestamp: number };

/**
 * Nearest block at or before `ts` (unix seconds). `getTimestamp(n)` returns
 * the timestamp of block n (monotonic non-decreasing). Searches [0, latest].
 * ts after the latest block returns the latest with beyondLatest=true; ts
 * before block 0 is reported as before_range.
 */
export async function findBlockByTime(
  getTimestamp: (n: number) => Promise<number>,
  latest: number,
  ts: number
): Promise<BlockByTime> {
  const first = await getTimestamp(0);
  if (ts < first) return { status: 'before_range', earliestTimestamp: first };
  const last = await getTimestamp(latest);
  if (ts >= last) return { status: 'found', number: latest, timestamp: last, beyondLatest: ts > last };
  let lo = 0;
  let hi = latest; // invariant: ts(lo) <= ts < ts(hi)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await getTimestamp(mid)) <= ts) lo = mid;
    else hi = mid;
  }
  return { status: 'found', number: lo, timestamp: await getTimestamp(lo), beyondLatest: false };
}
