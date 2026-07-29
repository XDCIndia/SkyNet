import { clientAccentColor, clientMarkGlyph } from '@/lib/clients';

export interface ClientLogoProps {
  /** Stable grouping key from parseClient()/aggregateClientDiversity(), e.g. 'geth', 'unknown'. */
  clientKey: string;
  /** Display name, e.g. 'Geth'. Used to derive the lettermark glyph. */
  name: string;
  /** Rank (0-based) in a count-sorted list — keeps an unrecognized client's fallback color stable. */
  rank?: number;
  className?: string;
}

/**
 * Neutral per-client lettermark (issue #870).
 *
 * This app does not embed any third-party client logos: they are trademarked
 * marks whose usage licence can't be verified from this environment (no
 * network access to check), so every client — geth, erigon, reth,
 * nethermind, besu, the 'unknown' bucket, and any client type that shows up
 * in telemetry tomorrow and has no entry here at all — gets the same kind of
 * mark: a single glyph in a stable per-client color. See PR #870 for the
 * full per-asset provenance note.
 *
 * Purely decorative: the adjacent text label (rendered by the caller) is
 * what actually names the client, so this is `aria-hidden`. Color is never
 * the only distinguishing signal — the glyph itself (and the text label)
 * carry the information for colour-blind readers.
 */
export default function ClientLogo({ clientKey, name, rank = 0, className = '' }: ClientLogoProps) {
  const color = clientAccentColor(clientKey, rank);
  const glyph = clientMarkGlyph(clientKey, name);

  return (
    <span
      aria-hidden="true"
      className={`inline-flex items-center justify-center w-5 h-5 rounded-full shrink-0 text-xs font-medium text-white ${className}`}
      style={{ backgroundColor: color }}
    >
      {glyph}
    </span>
  );
}
