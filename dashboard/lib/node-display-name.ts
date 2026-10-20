/**
 * Ethstats names embed the client build and the host IP, e.g.
 * `xdc02-net2030-geth-v1.17.8-xdc.14-eb5464a0-seal08-135-181-117-109`.
 * Truncated in a table cell, every row reads `xdc02-net2030-geth-v1.1…` and the
 * part that tells nodes apart (`seal08`) is hidden. The build is already in the
 * Client column, so drop it and the trailing IP for display:
 * `xdc02-net2030-geth-seal08`. Callers keep the full name in a tooltip.
 */
const BUILD_SEGMENT = /-v\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?(?:-[0-9a-f]{7,40})?(?=-|$)/i;
const TRAILING_IPV4 = /-\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}$/;

export function compactNodeName(name: string): string {
  const compact = name.replace(BUILD_SEGMENT, '').replace(TRAILING_IPV4, '');
  return compact || name;
}
