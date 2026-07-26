/**
 * Peer quality scoring (Issue #105).
 *
 * Scores a peer 0–100 from the signals the dashboard already has:
 * - latency_ms from recent peer snapshots (primary signal)
 * - negotiated eth protocol version (wire-protocol reliability)
 * - geo-enrichment success (peer is known/reachable)
 *
 * Pure functions so they can be unit-tested without rendering the page.
 */

export interface PeerQualityInput {
  latencyMs?: number | null;
  protocols?: string[];
  country?: string | null;
}

/** Peers at or above this score are highlighted as recommended for injection. */
export const RECOMMENDED_PEER_SCORE = 85;

/**
 * Highest eth/NN protocol version a peer advertised (0 when none/unknown).
 */
export function maxEthProtocolVersion(protocols?: string[]): number {
  if (!protocols?.length) return 0;
  let max = 0;
  for (const proto of protocols) {
    const match = /^eth\/(\d+)$/.exec(proto.trim());
    if (match) max = Math.max(max, parseInt(match[1]!, 10));
  }
  return max;
}

/**
 * Compute a 0–100 quality score from latency and reliability signals.
 */
export function computePeerQualityScore(peer: PeerQualityInput): number {
  let score = 100;

  // Latency — primary signal
  const latency = peer.latencyMs;
  if (latency === null || latency === undefined) {
    score -= 10; // no measurement yet
  } else if (latency < 50) {
    score -= 0; // excellent
  } else if (latency < 100) {
    score -= 5;
  } else if (latency < 200) {
    score -= 20;
  } else if (latency < 400) {
    score -= 40;
  } else {
    score -= 60; // effectively unusable
  }

  // Protocol recency — reliability of the negotiated wire protocol
  const version = maxEthProtocolVersion(peer.protocols);
  if (version >= 65) {
    score -= 0; // eth/65+ (incl. eth/68, eth/100)
  } else if (version >= 63) {
    score -= 10;
  } else if (version > 0) {
    score -= 20; // eth/62 and older
  } else {
    score -= 5; // unknown protocol
  }

  // Geo enrichment succeeded → peer resolved to a known host
  if (!peer.country || peer.country === 'Unknown') {
    score -= 5;
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * Whether a peer is a good candidate for one-click injection.
 */
export function isRecommendedPeer(peer: PeerQualityInput): boolean {
  return computePeerQualityScore(peer) >= RECOMMENDED_PEER_SCORE;
}
