/**
 * rpc_tls active probe: pure classification (no sockets, no node:tls).
 * The runner (tls.ts) gathers an observation; this turns it into a result.
 *
 * Rules (design: PQ layers, section 3.1):
 *   PQ        the hybrid group (X25519MLKEM768) was negotiated on a TLS 1.3 handshake
 *   Classical the runtime self-test passed, the handshake completed, and the group is not hybrid
 *   Unknown   TCP/DNS/TLS failure, timeout, a runtime that cannot offer the hybrid group, or a stale result
 * A failed or stale probe is Unknown, never Classical. `scope` is never 'node': a client cannot prove who terminates TLS.
 *
 * Nothing here stores a hostname or IP. Errors are reduced to a code, the terminator to a product name.
 */

export const HYBRID_GROUP = 'X25519MLKEM768';
/** A probe older than this no longer says anything about the endpoint. */
export const TLS_PROBE_STALE_AFTER_MS = 15 * 60 * 1000;
/** Honest label for what this probe can and cannot see. */
export const TLS_PROXY_LABEL = 'proxy-terminated: PQ key exchange, classical certificate';

export interface HandshakeObs {
  ok: boolean;
  /** Error code only (for example ETIMEDOUT, ENOTFOUND, ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION). Never a message: messages can carry a host. */
  error?: string;
  /** The endpoint answered with a TLS alert (refused this offer), as opposed to a network failure. */
  refused?: boolean;
  protocol?: string | null;
  cipher?: string | null;
  /** Negotiated key-exchange group name from getEphemeralKeyInfo (`type: 'TLSGroup'` for hybrids, `ECDH` curve name otherwise). */
  group?: string | null;
  /** Certificate public key, for example "ECDSA P-256", "RSA-2048", "ml-dsa-65". */
  certKey?: string | null;
  certNotAfter?: string | null;
}
export interface HttpObs { status: number; server?: string | null; via?: string | null; cfRay?: boolean }
export interface SelfTestObs { ok: boolean; reason?: string; nodeVersion: string }
export interface TlsProbeObservation {
  selfTest: SelfTestObs;
  /** Step A: TLS 1.3, groups X25519MLKEM768:X25519. */
  hybrid: HandshakeObs;
  /** Step B: TLS 1.3, X25519 only. Null when A failed (nothing to compare). */
  classicalOnly: HandshakeObs | null;
  /** Step C: POST eth_chainId on the A session. Null when it failed. */
  http: HttpObs | null;
}

export type TlsStatus = 'PQ' | 'Classical' | 'Unknown';
export type TlsScope = 'cdn-edge' | 'edge-proxy' | 'unknown';
export interface TlsProbeResult {
  status: TlsStatus;
  /** Why the status is Unknown (empty otherwise). */
  reason: string | null;
  group: string | null;
  protocol: string | null;
  cipher: string | null;
  certKey: string | null;
  certNotAfter: string | null;
  /** true: a classical-only client was accepted; false: refused with a TLS alert (pq-only); null: not known. */
  classicalAccepted: boolean | null;
  scope: TlsScope;
  /** Product name matched from response headers (cloudflare, Caddy, nginx, ...). */
  terminator: string | null;
  httpStatus: number | null;
}

const PROXIES: [RegExp, string][] = [
  [/caddy/i, 'Caddy'], [/nginx/i, 'nginx'], [/envoy/i, 'envoy'], [/haproxy/i, 'HAProxy'], [/traefik/i, 'Traefik'], [/apache/i, 'Apache'],
];

/** Which kind of hop answered, from response headers only. Never 'node'. */
export function terminationOf(http: HttpObs | null): { scope: TlsScope; terminator: string | null } {
  if (!http) return { scope: 'unknown', terminator: null };
  if (http.cfRay || /cloudflare/i.test(http.server ?? '')) return { scope: 'cdn-edge', terminator: 'cloudflare' };
  const text = `${http.server ?? ''} ${http.via ?? ''}`;
  for (const [re, name] of PROXIES) if (re.test(text)) return { scope: 'edge-proxy', terminator: name };
  // A Via header with an unnamed proxy still shows a proxy hop.
  if (http.via) return { scope: 'edge-proxy', terminator: null };
  return { scope: 'unknown', terminator: null };
}

const isHybrid = (g: string | null | undefined): g is string => !!g && /MLKEM/i.test(g);

export function classifyTlsProbe(obs: TlsProbeObservation): TlsProbeResult {
  const { hybrid, classicalOnly } = obs;
  const { scope, terminator } = terminationOf(obs.http);
  const base: TlsProbeResult = {
    status: 'Unknown', reason: null, group: hybrid.group ?? null, protocol: hybrid.protocol ?? null, cipher: hybrid.cipher ?? null,
    certKey: hybrid.certKey ?? null, certNotAfter: hybrid.certNotAfter ?? null,
    classicalAccepted: classicalOnly ? (classicalOnly.ok ? true : classicalOnly.refused ? false : null) : null,
    scope, terminator, httpStatus: obs.http?.status ?? null,
  };
  if (!obs.selfTest.ok) return { ...base, reason: `probe runtime cannot offer ${HYBRID_GROUP}${obs.selfTest.reason ? ` (${obs.selfTest.reason})` : ''}` };
  if (!hybrid.ok) return { ...base, reason: `TLS probe failed${hybrid.error ? `: ${hybrid.error}` : ''}` };
  if (hybrid.protocol && hybrid.protocol !== 'TLSv1.3') return { ...base, reason: `negotiated ${hybrid.protocol}, no key-exchange group to read` };
  if (!hybrid.group) return { ...base, reason: 'handshake completed but the negotiated group was not reported' };
  if (isHybrid(hybrid.group)) return { ...base, status: 'PQ' };
  return { ...base, status: 'Classical' };
}

/** A stored probe, as the status builder reads it. `probedAt` is an ISO string. */
export interface StoredProbe { targetLabel: string; region: string; probedAt: string; ok: boolean; result: TlsProbeResult }

export function probeAgeMs(p: StoredProbe, now: Date): number {
  return now.getTime() - Date.parse(p.probedAt);
}
export const isFreshProbe = (p: StoredProbe, now: Date, staleAfterMs = TLS_PROBE_STALE_AFTER_MS): boolean => {
  const age = probeAgeMs(p, now);
  return Number.isFinite(age) && age <= staleAfterMs;
};
