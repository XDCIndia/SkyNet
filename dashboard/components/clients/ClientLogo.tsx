import { clientAccentColor, clientMarkGlyph, clientMarkImage } from '@/lib/clients';
import BesuMark from './BesuMark';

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
 * Per-client avatar mark (issue #870, real marks added #913 phase 4).
 *
 * Five known execution clients (geth, erigon, reth, besu, nethermind) get
 * their own real, local mark — see lib/clients.ts's CLIENT_MARK_IMAGES doc
 * comment and BesuMark.tsx for the per-asset provenance; the owner
 * explicitly overrode #870's "no verifiable licence" call for this epic.
 * Local assets only: no CDN, no remote fetch, no external `<img src>`.
 *
 * Every other client key — the 'unknown' bucket, the legacy 'xdc'/'xone'
 * clients, and any client_type that shows up in telemetry tomorrow with no
 * entry here at all — falls back to the neutral single-glyph lettermark
 * (clientMarkGlyph) in a stable per-client color, so an unrecognized client
 * never renders a broken image and never gets a fabricated mark.
 *
 * Purely decorative either way: the adjacent text label (rendered by the
 * caller) is what actually names the client, so the mark is `aria-hidden`.
 * For the glyph fallback, color is never the only distinguishing signal —
 * the glyph itself (and the text label) carry the information for
 * colour-blind readers.
 */
export default function ClientLogo({ clientKey, name, rank = 0, className = '' }: ClientLogoProps) {
  const markImage = clientMarkImage(clientKey);
  if (markImage) {
    return (
      <img
        src={markImage.src}
        alt=""
        aria-hidden="true"
        width={markImage.width}
        height={markImage.height}
        className={`inline-block w-5 h-5 rounded-full object-cover shrink-0 ${className}`}
      />
    );
  }

  if (clientKey === 'besu') {
    return (
      <span aria-hidden="true" className={`inline-flex items-center justify-center w-5 h-5 shrink-0 ${className}`}>
        <BesuMark className="w-4 h-4" />
      </span>
    );
  }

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
