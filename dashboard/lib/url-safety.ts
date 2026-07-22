/**
 * SSRF protection for server-side fetches of operator/node-supplied URLs
 * (#446). node.host is free-form text supplied at public registration, so
 * before the server fetches it we must ensure it points at a public
 * HTTP(S) endpoint — not loopback, link-local (cloud metadata!), or
 * private network space.
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
]);

function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true; // 0/8, 10/8, loopback
  if (a === 169 && b === 254) return true; // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a >= 224) return true; // multicast/reserved/broadcast
  return false;
}

function isPrivateIPv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '::1' || h === '::') return true; // loopback / unspecified
  if (h.startsWith('fe80')) return true; // link-local
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // unique-local
  // IPv4-mapped IPv6 — re-check the embedded v4 address
  const mapped = h.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIPv4(mapped[1] as string);
  return false;
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/**
 * Normalize and validate a node RPC host for server-side fetching.
 * Accepts full URLs or bare host[:port] (http:// assumed). Returns a
 * normalized URL string. Throws UnsafeUrlError for anything non-HTTP(S)
 * or pointing at non-public address space.
 *
 * NOTE: this validates the literal host only — DNS-rebinding (a public
 * hostname resolving to a private IP) is out of scope and would need a
 * resolution-time check.
 */
export function assertSafeRpcUrl(raw: string): string {
  if (!raw || typeof raw !== 'string') {
    throw new UnsafeUrlError('Empty host');
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UnsafeUrlError(`Invalid host URL: ${raw.slice(0, 64)}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError(`Disallowed protocol: ${url.protocol}`);
  }

  const host = url.hostname.toLowerCase();
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateIPv4(host) ||
    isPrivateIPv6(host)
  ) {
    throw new UnsafeUrlError('Host resolves to a disallowed address range');
  }

  return url.toString();
}
