/**
 * Map a human network name to its XDC chain id (#544).
 *
 * Returns undefined for unknown/unmappable networks — callers must treat
 * undefined as "chain unknown" (nullable chain_id), never guess a default:
 * stamping the wrong chain is a correctness lie worse than NULL.
 */
export function chainIdForNetwork(
  network: string | null | undefined
): number | undefined {
  if (!network) return undefined;
  const n = network.trim().toLowerCase();
  if (n === 'mainnet') return 50;
  if (n === 'apothem') return 51;
  if (n === 'devnet') return 5151;
  const id = parseInt(n, 10);
  return Number.isNaN(id) ? undefined : id;
}
