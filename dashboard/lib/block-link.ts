/**
 * Canonical link rule for block URLs — issue #1217.
 *
 * - Chains with an `explorerBaseUrl` → external explorer block page.
 * - Chains without one → internal SkyNet block page `/stats/block?net=<id>&n=<block>`.
 */

export function blockLink(
  chainId: number,
  blockNumber: number,
  explorerBaseUrl: string | null
): string {
  if (explorerBaseUrl) {
    return `${explorerBaseUrl.replace(/\/$/, '')}/block/${blockNumber}`;
  }
  return `/stats/block?net=${chainId}&n=${blockNumber}`;
}
