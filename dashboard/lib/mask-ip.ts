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

/**
 * #957/#958 — build a `${chainId}:${name}`-keyed map for routes whose rows
 * come from `skynet.nodes.name` but whose client-side lookup key sometimes
 * uses the anon WS's `maskEmbeddedIps(name)` form instead (ws-server.ts's
 * `nodes` channel sends a different name per socket depending on auth —
 * masked for anonymous viewers, raw for admin-token viewers on the same
 * page). Keying on the raw name only leaves every such lookup unresolved
 * for anonymous viewers; keying on the masked name only would silently
 * break the admin-token viewers who join on the raw name. This claims BOTH
 * keys per row, exactly like `node-advancement`'s route (the first place
 * this was fixed, #958) — first-come ownership per key, tracked by each
 * row's own raw `name` as the "owner" identity, so that a second row
 * (different raw name) landing on the same key — whether via its raw or
 * masked form — is a collision. Every key touched by a collision is
 * DROPPED entirely (never merged/overwritten), so the client falls back to
 * its existing "not measured" wording instead of attributing one node's
 * figures to another.
 *
 * Shared by app/api/v1/stats/node-advancement/route.ts and
 * app/api/v1/stats/node-baselines/route.ts so the two routes that hit the
 * identical raw-vs-masked-name join solve it identically.
 */
export function buildMaskedKeyedMap<T>(
  rows: Array<{ chainId: number; name: string; value: T }>
): Record<string, T> {
  const result: Record<string, T> = {};
  const keyOwner = new Map<string, string>();
  const collidedKeys = new Set<string>();

  const claim = (key: string, ownerName: string, value: T) => {
    const owner = keyOwner.get(key);
    if (owner !== undefined && owner !== ownerName) {
      collidedKeys.add(key);
      return;
    }
    keyOwner.set(key, ownerName);
    result[key] = value;
  };

  for (const { chainId, name, value } of rows) {
    claim(`${chainId}:${name}`, name, value);

    const maskedName = maskEmbeddedIps(name);
    if (maskedName !== name) {
      claim(`${chainId}:${maskedName}`, name, value);
    }
  }

  for (const key of collidedKeys) {
    delete result[key];
  }

  return result;
}
