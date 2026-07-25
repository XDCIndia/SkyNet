import type { IncomingMessage } from 'http';

/**
 * Client IP for the standalone WS servers (ethstats-server, ws-server) —
 * the http.IncomingMessage twin of lib/rate-limiter.getClientIP (#533).
 *
 * Trust only what OUR reverse proxy sets (#551): nginx sets
 * `X-Real-IP: $remote_addr` (the true peer) and APPENDS the real peer to
 * `X-Forwarded-For` ($proxy_add_x_forwarded_for). The FIRST XFF entry is
 * client-controlled — trusting it let ethstats clients persist arbitrary
 * victim IPs as their nodes.node_ip (publicly rendered on /stats) and
 * spoof every IP in the ingest/WS logs.
 *
 * Order: X-Real-IP (proxy-set) → LAST XFF entry (the one our proxy appended)
 * → socket address → 'unknown'.
 */
export function remoteIpFromRequest(req: IncomingMessage): string {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();

  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last) return last;
  }

  return req.socket.remoteAddress || 'unknown';
}
