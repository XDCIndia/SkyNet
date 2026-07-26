/**
 * Map a human network name to its XDC chain id (#544).
 *
 * Thin wrapper over the chain registry (#495). Returns undefined for
 * unknown/unmappable networks — callers must treat undefined as
 * "chain unknown" (nullable chain_id), never guess a default: stamping the
 * wrong chain is a correctness lie worse than NULL.
 */
import { chainIdForNetworkName } from './chains';

export function chainIdForNetwork(
  network: string | null | undefined
): number | undefined {
  return chainIdForNetworkName(network);
}
