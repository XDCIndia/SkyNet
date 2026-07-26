/**
 * SSRF guard for operator-supplied hosts (#548).
 *
 * Public node registration accepts a `host`/`rpcUrl` that server-side jobs
 * (lib/collector.ts) later POST JSON-RPC to. Without validation this is a
 * blind SSRF primitive: http://169.254.169.254/, http://127.0.0.1:<port>,
 * http://10.x/… all work.
 *
 * We cannot require public DNS names — real dev fleets register docker
 * hostnames ("local-geth-mc", container IDs). So this validator rejects what
 * is verifiably dangerous:
 *   - non-http(s) URLs (when a scheme is present)
 *   - localhost / *.localhost
 *   - IP literals in loopback / RFC1918 / link-local / CGNAT / reserved ranges
 *     (v4 and v6)
 * Hostname-based SSRF (a public name that resolves to an internal IP) is
 * covered at FETCH time by resolveTimeHostError() below (lib/collector.ts
 * calls it before polling node-supplied hosts) — registration cannot do it
 * because dev fleets register docker names that only resolve on the host.
 * Residual: DNS-rebinding TOCTOU (lookup-then-connect re-resolves) is NOT
 * closed — that would need connecting to the validated address.
 *
 * Escape hatch for private dev fleets: REGISTRATION_ALLOW_PRIVATE_HOSTS=1.
 */

import { promises as dns } from 'dns';

const PRIVATE_V4_RANGES: Array<[number, number]> = [
  // [network, prefixLength]
  [0x00000000, 8],   // 0.0.0.0/8 "this host"
  [0x0a000000, 8],   // 10.0.0.0/8
  [0x64400000, 10],  // 100.64.0.0/10 CGNAT
  [0x7f000000, 8],   // 127.0.0.0/8 loopback
  [0xa9fe0000, 16],  // 169.254.0.0/16 link-local
  [0xac100000, 12],  // 172.16.0.0/12
  [0xc0000000, 24],  // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24],  // 192.0.2.0/24 TEST-NET-1
  [0xc0a80000, 16],  // 192.168.0.0/16
  [0xc6120000, 15],  // 198.18.0.0/15 benchmarking
  [0xc6336400, 24],  // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24],  // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4],   // 224.0.0.0/4 multicast
  [0xf0000000, 4],   // 240.0.0.0/4 reserved (incl. 255.255.255.255)
];

function parseIpv4(host: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const octet = parseInt(m[i] as string, 10);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n >>> 0;
}

function isPrivateIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (h === '::1' || h === '::') return true; // loopback / unspecified
  // Expand only the leading groups we need for prefix checks.
  const head = h.split(':')[0] ?? '';
  const first = parseInt(head || '0', 16);
  if (isNaN(first)) return false;
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  // IPv4-mapped ::ffff:a.b.c.d — re-check the embedded v4. The WHATWG URL
  // parser normalises the dotted form to hex groups (::ffff:127.0.0.1 →
  // ::ffff:7f00:1), so both spellings must be caught.
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1] as string, 16);
    const lo = parseInt(hexMapped[2] as string, 16);
    return isPrivateIpv4(((hi << 16) | lo) >>> 0);
  }
  const mapped =
    /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h) ??
    /^(?:0{1,4}:){5}ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (mapped) {
    const v4 = parseIpv4(mapped[1] as string);
    if (v4 !== null) return isPrivateIpv4(v4);
  }
  return false;
}

function isPrivateIpv4(n: number): boolean {
  return PRIVATE_V4_RANGES.some(([network, prefix]) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (n & mask) === (network & mask);
  });
}

/**
 * Returns a human-readable rejection reason when `raw` is not safe to hand to
 * server-side fetchers, or null when it is acceptable.
 */
export function hostValidationError(raw: string): string | null {
  if (process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS === '1') return null;

  const trimmed = raw.trim();
  if (!trimmed) return 'host must not be empty';

  // Normalise through the WHATWG URL parser BEFORE any checks: consumers
  // (lib/collector.ts) fetch these strings, and WHATWG parsing collapses
  // non-canonical IP encodings — 2130706433, 0x7f.1, 127.1, 0177.0.0.1 all
  // become 127.0.0.1. Checking the raw string misses them (r7 audit FAIL).
  let url: URL;
  if (trimmed.includes('://')) {
    try {
      url = new URL(trimmed);
    } catch {
      return 'host is not a valid URL';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return `unsupported protocol "${url.protocol}" — only http/https allowed`;
    }
  } else {
    if (trimmed.includes('@')) return 'host must not contain credentials';
    try {
      url = new URL('http://' + trimmed);
    } catch {
      // Bare IPv6 literal — WHATWG requires brackets (2a01:4f9:…::2).
      if (!trimmed.startsWith('[') && trimmed.includes(':')) {
        try {
          url = new URL('http://[' + trimmed + ']');
        } catch {
          return 'host is not valid';
        }
      } else {
        return 'host is not valid';
      }
    }
  }

  // url.hostname is the normalised form; strip v6 brackets and trailing dots
  // ("127.0.0.1." and "localhost." still resolve to loopback).
  let host = url.hostname;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);

  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost')) {
    return 'localhost hosts are not allowed';
  }

  const v4 = parseIpv4(host);
  if (v4 !== null) {
    if (isPrivateIpv4(v4)) return 'private/reserved IP addresses are not allowed';
    return null;
  }

  if (host.includes(':')) {
    if (isPrivateIpv6(host)) return 'private/reserved IPv6 addresses are not allowed';
    return null;
  }

  // Arbitrary hostname (incl. docker names) — allowed; see header comment.
  return null;
}

/**
 * Save-time SSRF validation for alert-channel webhook URLs (#460).
 *
 * Stricter than hostValidationError() above: the URL must be a fully-formed
 * http(s) URL (no bare hosts — alert delivery always fetches the string
 * as-is), and embedded credentials (https://user:pass@host/) are rejected
 * because they leak into logs, error messages, and outbound Host/Auth
 * handling. Private/loopback targets are rejected via hostValidationError().
 *
 * Returns a human-readable rejection reason, or null when acceptable.
 */
export function webhookUrlValidationError(raw: string): string | null {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return 'webhook URL is not valid';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `unsupported protocol "${url.protocol}" — only http/https allowed`;
  }
  if (url.username || url.password) {
    return 'webhook URL must not contain embedded credentials';
  }
  return hostValidationError(trimmed);
}

/**
 * Resolve-time companion to hostValidationError (#605), for use at FETCH time
 * on node-supplied hosts (lib/collector.ts). `hostname` must be an
 * already-normalised URL hostname (v6 brackets are stripped here).
 *
 * Returns a rejection reason when the host is — or resolves to — a
 * private/reserved address, or null when acceptable. DNS failures fail OPEN
 * (return null): dev fleets register docker names that only resolve inside
 * their own network, and the fetch itself fails naturally for unresolvable
 * names. This closes the public-name→private-IP bypass; the redirect bypass
 * is closed by the caller (redirect:'manual' + 3xx-as-failure).
 */
export async function resolveTimeHostError(hostname: string): Promise<string | null> {
  if (process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS === '1') return null;

  let host = hostname.trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return 'host must not be empty';

  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost')) {
    return 'localhost hosts are not allowed';
  }

  const v4 = parseIpv4(host);
  if (v4 !== null) {
    if (isPrivateIpv4(v4)) return 'private/reserved IP addresses are not allowed';
    return null;
  }

  if (host.includes(':')) {
    if (isPrivateIpv6(host)) return 'private/reserved IPv6 addresses are not allowed';
    return null;
  }

  // Hostname: re-check what it actually resolves to.
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    return null; // unresolvable (docker names, dead hosts) — fetch fails naturally
  }
  for (const { address, family } of answers) {
    if (family === 4) {
      const a = parseIpv4(address);
      if (a !== null && isPrivateIpv4(a)) {
        return `hostname resolves to private/reserved address ${address}`;
      }
    } else if (isPrivateIpv6(address)) {
      return `hostname resolves to private/reserved address ${address}`;
    }
  }
  return null;
}
