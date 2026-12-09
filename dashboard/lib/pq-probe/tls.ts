/**
 * rpc_tls active probe runner (Node 24+: OpenSSL 3.5 can offer X25519MLKEM768; Node 22 cannot, see self-test.ts).
 * Per target, per run (design: PQ layers, section 3.1):
 *   A  TLS 1.3, groups X25519MLKEM768:X25519  -> negotiated group, protocol, cipher, certificate key type and expiry
 *   B  TLS 1.3, group X25519 only             -> does the endpoint still accept classical clients
 *   C  on the A session: POST eth_chainId     -> HTTP status and termination fingerprint (server / via / cf-ray)
 * Only one outbound TLS client per step, to the target host and port from configuration. Nothing is stored here.
 */
import tls from 'node:tls';
import net from 'node:net';
import { HYBRID_GROUP, type HandshakeObs, type HttpObs, type SelfTestObs, type TlsProbeObservation } from './classify';

const UA = 'SkyNet-PQ-probe/1.0';
const BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });

export interface ProbeUrl { host: string; port: number; path: string }

/** https only: a plain http URL cannot be a TLS target. */
export function parseProbeUrl(raw: string): ProbeUrl | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || !u.hostname) return null;
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port ? Number(u.port) : 443, path: `${u.pathname || '/'}${u.search}` };
  } catch { return null; }
}

/** Error code only. Messages from node:tls and node:net can carry the host name. */
export const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  // OpenSSL alert codes look like ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE: keep them readable, drop the slash.
  const code = typeof c === 'string' ? c.replace(/\//g, '_') : '';
  return /^[A-Za-z0-9_]{2,80}$/.test(code) ? code : 'ERROR';
};

function certKeyOf(s: tls.TLSSocket): { certKey: string | null; certNotAfter: string | null } {
  try {
    const c = s.getPeerX509Certificate?.();
    if (!c) return { certKey: null, certNotAfter: null };
    const k = c.publicKey;
    const d = k.asymmetricKeyDetails as { namedCurve?: string; modulusLength?: number } | undefined;
    let certKey: string = k.asymmetricKeyType ?? 'unknown';
    if (certKey === 'ec') certKey = d?.namedCurve === 'prime256v1' ? 'ECDSA P-256' : d?.namedCurve === 'secp384r1' ? 'ECDSA P-384' : `ECDSA ${d?.namedCurve ?? 'unknown curve'}`;
    else if (certKey === 'rsa') certKey = `RSA-${d?.modulusLength ?? '?'}`;
    const t = Date.parse(c.validTo);
    return { certKey, certNotAfter: Number.isFinite(t) ? new Date(t).toISOString() : null };
  } catch { return { certKey: null, certNotAfter: null }; }
}

interface Opened { obs: HandshakeObs; socket: tls.TLSSocket | null }

function open(t: ProbeUrl, groups: string, timeoutMs: number, ca?: string): Promise<Opened> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (o: Opened) => { if (!settled) { settled = true; resolve(o); } };
    const s = tls.connect({
      host: t.host, port: t.port, ...(net.isIP(t.host) ? {} : { servername: t.host }),
      ecdhCurve: groups, minVersion: 'TLSv1.3', ALPNProtocols: ['http/1.1'], ...(ca ? { ca } : {}),
    }, () => {
      const k = s.getEphemeralKeyInfo() as { name?: string };
      done({ obs: { ok: true, protocol: s.getProtocol(), cipher: s.getCipher()?.name ?? null, group: k?.name ?? null, ...certKeyOf(s) }, socket: s });
    });
    s.setTimeout(timeoutMs, () => { s.destroy(); done({ obs: { ok: false, error: 'ETIMEDOUT' }, socket: null }); });
    s.on('error', (e) => { const error = errorCode(e); done({ obs: { ok: false, error, refused: error.startsWith('ERR_SSL_') }, socket: null }); });
  });
}

/** Read status line and the three fingerprint headers from the response to one POST, then close. */
function post(s: tls.TLSSocket, t: ProbeUrl, timeoutMs: number): Promise<HttpObs | null> {
  return new Promise((resolve) => {
    let buf = '';
    let settled = false;
    const done = (v: HttpObs | null) => { if (!settled) { settled = true; s.destroy(); resolve(v); } };
    s.setTimeout(timeoutMs, () => done(null));
    s.on('error', () => done(null));
    s.on('close', () => done(parse(buf)));
    s.on('data', (d: Buffer) => {
      buf += d.toString('latin1');
      if (buf.length > 16_384 || buf.includes('\r\n\r\n')) done(parse(buf));
    });
    const host = t.port === 443 ? t.host : `${t.host}:${t.port}`;
    s.write(`POST ${t.path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ${UA}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(BODY)}\r\nConnection: close\r\n\r\n${BODY}`);
  });
}

export function parse(raw: string): HttpObs | null {
  const head = raw.split('\r\n\r\n')[0] ?? '';
  const lines = head.split('\r\n');
  const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(lines[0] ?? '');
  if (!m) return null;
  const h = new Map<string, string>();
  for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) h.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()); }
  return { status: Number(m[1]), server: h.get('server') ?? null, via: h.get('via') ?? null, cfRay: h.has('cf-ray') };
}

export async function runTlsProbe(rawUrl: string, selfTest: SelfTestObs, opts: { timeoutMs?: number; /** Test seam: extra trusted CA (PEM), for a local server with a throwaway certificate. */ ca?: string } = {}): Promise<TlsProbeObservation> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const t = parseProbeUrl(rawUrl);
  if (!t) return { selfTest, hybrid: { ok: false, error: 'INVALID_TARGET' }, classicalOnly: null, http: null };
  const a = await open(t, `${HYBRID_GROUP}:X25519`, timeoutMs, opts.ca);
  if (!a.socket) return { selfTest, hybrid: a.obs, classicalOnly: null, http: null };
  const http = await post(a.socket, t, timeoutMs);
  const b = await open(t, 'X25519', timeoutMs, opts.ca);
  b.socket?.destroy();
  return { selfTest, hybrid: a.obs, classicalOnly: b.obs, http };
}
