/**
 * Mask a node IP for ANONYMOUS consumers of the public WS `nodes` channel
 * (R9). Full node IPs + client versions on a public feed are a ready-made
 * target list for DDoS/fingerprinting of validators — leaders
 * (ethernodes.org) deliberately publish no node IPs.
 *
 * Display masking only: IPv4 loses its last octet, IPv6 keeps its first two
 * groups. Authenticated ops sockets still receive full IPs (the broadcast
 * layer picks the variant per socket).
 */
export function maskPublicIp(ip: string | null): string | null {
  if (!ip) return ip;
  if (ip.includes('.')) {
    // IPv4 or IPv4-mapped IPv6 — blank the last dotted octet.
    const cut = ip.lastIndexOf('.');
    const tail = ip.slice(cut + 1);
    return /^\d{1,3}$/.test(tail) ? ip.slice(0, cut) + '.x' : ip;
  }
  if (ip.includes(':')) {
    const head = ip.split(':').filter((g) => g.length > 0).slice(0, 2);
    return head.length > 0 ? head.join(':') + '::' : '::';
  }
  return ip; // not an IP literal (hostname) — nothing meaningful to mask
}

/**
 * Mask IPv4 literals embedded in operator-controlled strings (R10). Node
 * names like "geth-apothem-203.0.113.10" republish the very target list the
 * `ip` field masking removes — the anon feed must not reassemble it through
 * a side channel. The surrounding text is preserved (names stay usable as
 * display identities); only dotted quads are masked.
 */
export function maskEmbeddedIps(value: string): string {
  return value.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (m) => maskPublicIp(m) ?? m);
}
