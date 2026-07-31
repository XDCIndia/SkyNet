/**
 * Shared "what identifies a network" helpers (#916, refs #913).
 *
 * Extracted out of components/stats/NetworkSelector.tsx so the selector pill
 * dots and the Recent Blocks fleet-mode row identity (§4.3 of the design
 * doc) can never drift apart — before this module existed, NetworkSelector
 * had its own private `KNOWN_DOT_CLASSES`/`dotClassFor`, and RecentBlocks
 * would otherwise have needed a second, independently-maintained copy.
 *
 * Dependency-free (only depends on lib/chains.ts, itself dependency-free) so
 * it can be imported from any client component.
 */

import { chainLabel } from './chains';

/**
 * Presentation-only dot colors for known networks. Decorative only — every
 * consumer must also render the name in text (shape + text, never color
 * alone; see #916 §4.3 and the no-hardcoded-hex/no-hex-in-classnames ESLint
 * errors that make theme-var-only colour non-negotiable).
 */
const KNOWN_DOT_CLASSES: Record<number, string> = {
  50: 'bg-[var(--accent-blue)]',
  51: 'bg-[var(--success)]',
  5151: 'bg-[var(--warning)]',
};

/** Theme-var dot class for a chain id; unknown chains fall back to a muted
 *  neutral dot (never a fabricated brand colour — #826). */
export function dotClassFor(chainId: number): string {
  return KNOWN_DOT_CLASSES[chainId] ?? 'bg-[var(--text-muted)]';
}

/**
 * Whether a chain's display name is the synthesized `Network {id}` fallback
 * (lib/chains.ts `fallbackConfig`) — i.e. the name carries no information
 * beyond the id itself.
 */
export function isSyntheticIdName(chainId: number, name: string): boolean {
  return name === `Network ${chainId}`;
}

/**
 * #916 §4.3: the muted `#id` suffix belongs next to every real registry name
 * ("XDC Mainnet #50" — disambiguates against future similarly-named chains
 * and matches the `?net=` deep-link vocabulary), but must be suppressed when
 * the name IS just the id already synthesized as text ("Network 20931
 * #20931" is the exact repeated-value noise this revamp removes).
 */
export function showChainIdSuffix(chainId: number, name: string): boolean {
  return !isSyntheticIdName(chainId, name);
}

export interface ChainIdentity {
  chainId: number;
  name: string;
  dotClass: string;
  /** Whether the muted `#{chainId}` suffix should render next to `name`. */
  showIdSuffix: boolean;
}

/** One-stop "how do I render this chain's identity" bundle for row-scale UI
 *  (§4.3): `[dot] name  #id?`. */
export function chainIdentity(chainId: number): ChainIdentity {
  const name = chainLabel(chainId);
  return {
    chainId,
    name,
    dotClass: dotClassFor(chainId),
    showIdSuffix: showChainIdSuffix(chainId, name),
  };
}
