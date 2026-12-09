/**
 * rpc_tls active probe: classification, stored-result row (pass / fail / stale), hostname hygiene, badge text,
 * target configuration, PM2 app definition, and a real-socket integration tier (Node 24+ with openssl; skipped otherwise).
 * No test touches a real host: the integration servers listen on the loopback name only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { levelOf, notCoveredOf } from '@/lib/pqc-badge';
import { buildPqStatus, type PqRow, type PqStatusResult } from '@/lib/pq-status';
import {
  HYBRID_GROUP, TLS_PROBE_STALE_AFTER_MS, TLS_PROXY_LABEL, classifyTlsProbe, terminationOf,
  type HandshakeObs, type StoredProbe, type TlsProbeObservation, type TlsProbeResult,
} from '@/lib/pq-probe/classify';
import { generateLoopbackCert, runSelfTest, type LoopbackCert } from '@/lib/pq-probe/self-test';
import { parse, parseProbeUrl, runTlsProbe, errorCode } from '@/lib/pq-probe/tls';
import { probeTargets } from '@/lib/pq-probe/targets';
import { insertProbe, latestProbes, pruneProbes } from '@/lib/pq-layer-store';

vi.mock('@/lib/db', () => ({ query: vi.fn() }));

const NOW = new Date('2026-12-09T05:00:00Z');
const at = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000).toISOString();
const SELF_OK = { ok: true, nodeVersion: 'v24.0.0' };
const A_PQ: HandshakeObs = { ok: true, protocol: 'TLSv1.3', cipher: 'TLS_AES_128_GCM_SHA256', group: HYBRID_GROUP, certKey: 'ECDSA P-256', certNotAfter: '2027-02-01T00:00:00.000Z' };
const B_OK: HandshakeObs = { ok: true, protocol: 'TLSv1.3', group: 'X25519' };
const HTTP_CADDY = { status: 200, server: null, via: '1.1 Caddy', cfRay: false };
const obs = (o: Partial<TlsProbeObservation> = {}): TlsProbeObservation => ({ selfTest: SELF_OK, hybrid: A_PQ, classicalOnly: B_OK, http: HTTP_CADDY, ...o });

describe('classifyTlsProbe', () => {
  it('hybrid negotiated and classical-only accepted: PQ', () => {
    const r = classifyTlsProbe(obs());
    expect(r).toMatchObject({ status: 'PQ', group: HYBRID_GROUP, classicalAccepted: true, scope: 'edge-proxy', terminator: 'Caddy', httpStatus: 200, reason: null });
  });
  it('hybrid negotiated and classical-only refused with an alert: PQ (pq-only)', () => {
    const r = classifyTlsProbe(obs({ classicalOnly: { ok: false, error: 'ERR_SSL_TLSV1_ALERT_HANDSHAKE_FAILURE', refused: true } }));
    expect(r).toMatchObject({ status: 'PQ', classicalAccepted: false });
  });
  it('classical-only failing for a network reason is "not known", not "refused"', () => {
    expect(classifyTlsProbe(obs({ classicalOnly: { ok: false, error: 'ETIMEDOUT' } })).classicalAccepted).toBeNull();
  });
  it('X25519 negotiated with a passing self-test: Classical', () => {
    const r = classifyTlsProbe(obs({ hybrid: { ...A_PQ, group: 'X25519' } }));
    expect(r).toMatchObject({ status: 'Classical', group: 'X25519', reason: null });
  });
  it('self-test failed: Unknown, never Classical, with the reason', () => {
    const r = classifyTlsProbe(obs({ selfTest: { ok: false, reason: 'runtime rejects the hybrid group', nodeVersion: 'v22.0.0' }, hybrid: { ...A_PQ, group: 'X25519' } }));
    expect(r.status).toBe('Unknown');
    expect(r.reason).toContain(`cannot offer ${HYBRID_GROUP}`);
  });
  it.each(['ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION'])('connect or handshake error %s: Unknown', (error) => {
    const r = classifyTlsProbe(obs({ hybrid: { ok: false, error }, classicalOnly: null, http: null }));
    expect(r.status).toBe('Unknown');
    expect(r.reason).toBe(`TLS probe failed: ${error}`);
  });
  it('a TLS 1.2 answer or a missing group is Unknown', () => {
    expect(classifyTlsProbe(obs({ hybrid: { ...A_PQ, protocol: 'TLSv1.2' } })).status).toBe('Unknown');
    expect(classifyTlsProbe(obs({ hybrid: { ...A_PQ, group: null } })).status).toBe('Unknown');
  });
  it('another ML-KEM hybrid counts as PQ', () => {
    expect(classifyTlsProbe(obs({ hybrid: { ...A_PQ, group: 'SecP256r1MLKEM768' } })).status).toBe('PQ');
  });
});

describe('terminationOf', () => {
  it.each([
    [{ status: 200, server: 'cloudflare', via: '1.1 Caddy', cfRay: true }, 'cdn-edge', 'cloudflare'],
    [{ status: 200, server: 'cloudflare', via: null, cfRay: false }, 'cdn-edge', 'cloudflare'],
    [{ status: 200, server: null, via: '1.1 Caddy', cfRay: false }, 'edge-proxy', 'Caddy'],
    [{ status: 405, server: 'Caddy', via: null, cfRay: false }, 'edge-proxy', 'Caddy'],
    [{ status: 200, server: 'nginx/1.25', via: null, cfRay: false }, 'edge-proxy', 'nginx'],
    [{ status: 200, server: null, via: '1.1 some-proxy', cfRay: false }, 'edge-proxy', null],
    [{ status: 200, server: null, via: null, cfRay: false }, 'unknown', null],
  ])('%j -> %s', (http, scope, terminator) => {
    expect(terminationOf(http)).toEqual({ scope, terminator });
  });
  it('no HTTP answer: unknown; and the scope is never "node"', () => {
    expect(terminationOf(null)).toEqual({ scope: 'unknown', terminator: null });
    for (const h of [{ status: 200, server: 'node', via: null, cfRay: false }, { status: 200, server: 'xone', via: null, cfRay: false }]) expect(terminationOf(h).scope).not.toBe('node');
  });
});

const probe = (label: string, over: Partial<TlsProbeResult> = {}, o: { minAgo?: number; region?: string; ok?: boolean } = {}): StoredProbe => {
  const result = { ...classifyTlsProbe(obs()), ...over };
  return { targetLabel: label, region: o.region ?? 'region-a', probedAt: at(o.minAgo ?? 1), ok: o.ok ?? result.status !== 'Unknown', result };
};
const DECL = PQ_DECLARATIONS[5051]!;
const rowsOf = (tlsRow: PqRow) => buildPqStatus({ chainId: 5051, decl: DECL, beacon: null, el: null, tls: null, now: NOW }).rows.map((r) => (r.layer === 'rpc_tls' ? tlsRow : r));
const rowFor = (tlsProbes: StoredProbe[] | null, tlsWhy?: string): PqRow =>
  buildPqStatus({ chainId: 5051, decl: DECL, beacon: null, el: null, tls: tlsProbes, tlsWhy, now: NOW }).rows.find((r) => r.layer === 'rpc_tls')!;

describe('rpc_tls row from stored probes (pass / fail / stale)', () => {
  it('pass: fresh hybrid probe is PQ, measured, labelled proxy-terminated with a classical certificate', () => {
    const r = rowFor([probe('rpc')]);
    expect(r.status).toBe('PQ');
    expect(r.scheme).toBe('ML-KEM');
    expect(r.standard).toBe('FIPS 203');
    expect(r.mismatch).toBe(false);
    expect(r.evidence).toMatchObject({ source: 'measured', scope: 'edge-proxy', vantage: 'region-a', measuredAt: at(1) });
    expect(r.evidence.value).toContain(TLS_PROXY_LABEL);
    expect(r.evidence.value).toContain('proxy-terminated: PQ key exchange, classical certificate');
    expect(r.evidence.value).toContain(`rpc: ${HYBRID_GROUP} over TLS 1.3, ECDSA P-256 certificate; classical clients also accepted`);
    expect(r.evidence.value).toContain('not observable');
    expect(r.evidence.origin).toContain('TLS probe of the configured public RPC endpoint');
  });
  it('pass with a CDN-fronted second name: scope is cdn-edge, both names are listed', () => {
    const r = rowFor([probe('rpc'), probe('edge', { scope: 'cdn-edge', terminator: 'cloudflare' })]);
    expect(r.status).toBe('PQ');
    expect(r.evidence.scope).toBe('cdn-edge');
    expect(r.evidence.value).toMatch(/rpc: .*; edge: /);
  });
  it('fail: a failed probe is Unknown with the reason, from the declaration, never Classical', () => {
    const r = rowFor([probe('rpc', { status: 'Unknown', reason: 'TLS probe failed: ETIMEDOUT', group: null }, { ok: false })]);
    expect(r.status).toBe('Unknown');
    expect(r.mismatch).toBe(false);
    expect(r.evidence.source).toBe('declared');
    expect(r.evidence.value).toContain('hybrid key exchange');
    expect(r.evidence.origin).toContain('rpc: TLS probe failed: ETIMEDOUT');
  });
  it('fail: a runtime that could not offer the group reads Unknown even if a classical group was seen', () => {
    const bad = classifyTlsProbe(obs({ selfTest: { ok: false, reason: 'x', nodeVersion: 'v22.0.0' }, hybrid: { ...A_PQ, group: 'X25519' } }));
    const r = rowFor([{ targetLabel: 'rpc', region: 'region-a', probedAt: at(1), ok: false, result: bad }]);
    expect(r.status).toBe('Unknown');
    expect(r.evidence.origin).toContain('cannot offer');
  });
  it('stale: a good probe older than 15 minutes is Unknown and says how old it is', () => {
    expect(TLS_PROBE_STALE_AFTER_MS).toBe(15 * 60_000);
    const r = rowFor([probe('rpc', {}, { minAgo: 42 })]);
    expect(r.status).toBe('Unknown');
    expect(r.evidence.origin).toContain('last probe 42 min old (limit 15 min)');
    expect(rowFor([probe('rpc', {}, { minAgo: 15 })]).status).toBe('PQ');
    expect(rowFor([probe('rpc', {}, { minAgo: 16 })]).status).toBe('Unknown');
  });
  it('no stored result (probe not running, or the store could not be read) is Unknown / declared', () => {
    expect(rowFor([]).status).toBe('Unknown');
    expect(rowFor([]).evidence.source).toBe('declared');
    expect(rowFor(null, 'TLS probe results could not be read').evidence.origin).toContain('could not be read');
    expect(rowFor(null).status).toBe('Unknown');
  });
  it('Classical only from a fresh probe that completed with a classical group; the declaration then disagrees', () => {
    const r = rowFor([probe('rpc', { status: 'Classical', group: 'X25519' })]);
    expect(r.status).toBe('Classical');
    expect(r.mismatch).toBe(true);
    expect(r.evidence.source).toBe('measured');
    expect(r.evidence.value).not.toContain('PQ key exchange');
  });
  it('a stale or failed second name never turns a good name into PQ: the row is Unknown', () => {
    const r = rowFor([probe('rpc'), probe('edge', {}, { minAgo: 30 })]);
    expect(r.status).toBe('Unknown');
    expect(r.evidence.origin).toContain('edge: last probe 30 min old');
  });
  it('a stale second name does not hide a measured classical one', () => {
    expect(rowFor([probe('rpc', { status: 'Classical', group: 'X25519' }), probe('edge', {}, { minAgo: 30 })]).status).toBe('Classical');
  });
  it('an unidentified terminator is said so, and a PQ certificate changes the label', () => {
    expect(rowFor([probe('rpc', { scope: 'unknown', terminator: null })]).evidence.value).toContain('terminator not identified');
    expect(rowFor([probe('rpc', { certKey: 'ml-dsa-65' })]).evidence.value).toContain('PQ key exchange, PQ certificate');
  });
  it('the chip is not changed by rpc_tls', () => {
    const chip = (t: StoredProbe[]) => (buildPqStatus({ chainId: 5051, decl: DECL, beacon: null, el: null, tls: t, now: NOW }) as PqStatusResult).chip;
    expect(chip([probe('rpc')])).toBe(chip([]));
  });
});

describe('hostname hygiene', () => {
  const HOST = 'rpc-secret.example.test';
  const IP = ['203', '0', '113', '9'].join('.'); // documentation-range placeholder, built at runtime so no address literal is in the repo
  it('a row, a stored result and a target config never carry the host or IP', () => {
    // The observation carries only codes, product names and key types; build one the way the runner does and serialise everything.
    const result = classifyTlsProbe(obs({ hybrid: { ...A_PQ }, http: { status: 200, server: `Caddy ${HOST}`, via: `1.1 ${HOST} (${IP})`, cfRay: false } }));
    const stored = probe('rpc', result);
    const row = rowFor([stored]);
    const text = JSON.stringify({ result, row });
    expect(text).not.toContain(HOST);
    expect(text).not.toContain(IP);
    expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
  });
  it('error codes are reduced to a code, never a message', () => {
    expect(errorCode(Object.assign(new Error(`getaddrinfo ENOTFOUND ${HOST}`), { code: 'ENOTFOUND' }))).toBe('ENOTFOUND');
    expect(errorCode(new Error(`connect to ${HOST} failed`))).toBe('ERROR');
    expect(errorCode(Object.assign(new Error('x'), { code: `bad ${HOST}` }))).toBe('ERROR');
  });
});

describe('badge', () => {
  const rows = (tlsRow: PqRow) => buildPqStatus({ chainId: 5051, decl: DECL, beacon: null, el: null, tls: null, now: NOW }).rows.map((r) => (r.layer === 'rpc_tls' ? tlsRow : r));
  it('rpc_tls never decides the level, and the proxy caveat is listed when it is measured', () => {
    const pq = rowFor([probe('rpc')]);
    expect(levelOf(rows(pq))).toBe(levelOf(rows(rowFor([]))));
    const notCovered = notCoveredOf(rows(pq), 'unknown').join('\n');
    expect(notCovered).toContain('Public RPC TLS (proxy-terminated)');
    expect(notCovered).toContain('node-to-proxy hop');
    expect(notCovered).toContain('certificate authentication is classical');
    expect(notCoveredOf(rows(rowFor([])), 'unknown').join('\n')).toContain('Public RPC TLS (proxy-terminated): not measured');
  });
});

describe('chains without a TLS probe keep the declared-only rpc_tls row (same as before the probe)', () => {
  const MAIN_ROW = {
    layer: 'rpc_tls', status: 'Unknown', scheme: null, standard: null, conformance: 'unverified', mismatch: false, declared: null,
    evidence: { value: 'not measured', source: 'none', origin: 'not measurable over the public RPC · from the network configuration', measuredAt: null },
  };
  const others = Object.values(PQ_DECLARATIONS).filter((d) => !d.tlsProbe);
  it('only 5051 is probed', () => {
    expect(Object.values(PQ_DECLARATIONS).filter((d) => d.tlsProbe).map((d) => d.chainId)).toEqual([5051]);
    expect(others.length).toBeGreaterThan(0);
  });
  it.each(others.map((d) => [d.chainId, d] as const))('chain %i: row and notCovered text unchanged, stored probes ignored', (_id, d) => {
    for (const tlsProbes of [null, [], [probe('rpc')]]) {
      const r = buildPqStatus({ chainId: d.chainId, decl: d, beacon: null, el: null, tls: tlsProbes, now: NOW });
      expect(r.rows.find((x) => x.layer === 'rpc_tls')).toEqual(MAIN_ROW);
      const tlsLines = notCoveredOf(r.rows, 'unknown').filter((l) => /TLS/.test(l));
      expect(tlsLines).toEqual(['RPC TLS: not measured']);
    }
  });
  it('a chain that declares rpc_tls but has no probe keeps the plain name and the declared row', () => {
    const d = { chainId: 999_999, kind: 'xdpos' as const, layers: { rpc_tls: { scheme: 'ml-kem', note: 'hybrid key exchange' } } };
    const r = buildPqStatus({ chainId: d.chainId, decl: d, beacon: null, el: null, tls: [probe('rpc')], now: NOW });
    const row = r.rows.find((x) => x.layer === 'rpc_tls')!;
    expect(row).toMatchObject({ status: 'Unknown', evidence: { source: 'declared', origin: 'not measurable over the public RPC · from the network configuration · declared' } });
    expect(notCoveredOf(r.rows, 'unknown').filter((l) => /TLS/.test(l))).toEqual(['RPC TLS: not measured (declared ML-KEM)']);
  });
  it('5051 keeps the proxy-terminated name', () => {
    expect(notCoveredOf(rowsOf(rowFor([])), 'unknown').filter((l) => /TLS/.test(l))).toEqual(['Public RPC TLS (proxy-terminated): not measured (declared ML-KEM)']);
  });
});

describe('parseProbeUrl / parse (response head)', () => {
  it('accepts https only and defaults the port', () => {
    expect(parseProbeUrl('https://rpc.example.test/')).toEqual({ host: 'rpc.example.test', port: 443, path: '/' });
    expect(parseProbeUrl('https://rpc.example.test:8443/a?b=1')).toEqual({ host: 'rpc.example.test', port: 8443, path: '/a?b=1' });
    expect(parseProbeUrl('http://rpc.example.test/')).toBeNull();
    expect(parseProbeUrl('not a url')).toBeNull();
  });
  it('reads the status line and the three fingerprint headers', () => {
    expect(parse('HTTP/1.1 200 OK\r\nServer: cloudflare\r\nVia: 1.1 Caddy\r\ncf-ray: abc\r\n\r\n{}')).toEqual({ status: 200, server: 'cloudflare', via: '1.1 Caddy', cfRay: true });
    expect(parse('HTTP/2 405\r\nserver: Caddy\r\n\r\n')).toEqual({ status: 405, server: 'Caddy', via: null, cfRay: false });
    expect(parse('garbage')).toBeNull();
  });
});

describe('probeTargets', () => {
  it('uses the chain RPC URL as `rpc` and adds PQ_TLS_TARGETS entries; skips anything not https or not for a probed chain', () => {
    const { targets, skipped } = probeTargets({
      XDC_QNET5051_RPC_URL: 'https://rpc.example.test/,https://other.example.test/',
      PQ_TLS_TARGETS: '5051:edge=https://edge.example.test, 5051:bad=http://plain.example.test, 1:x=https://x.example.test, nonsense, 5051:rpc=https://dup.example.test',
    });
    expect(targets).toEqual([{ chainId: 5051, label: 'rpc', url: 'https://rpc.example.test/' }, { chainId: 5051, label: 'edge', url: 'https://edge.example.test' }]);
    expect(skipped).toBe(4);
  });
  it('probes nothing when no URL is configured', () => {
    expect(probeTargets({})).toEqual({ targets: [], skipped: 0 });
  });
});

describe('probe store', () => {
  it('inserts the classified result as JSON and nothing else', async () => {
    const calls: any[] = [];
    await insertProbe({ query: async (sql, params) => { calls.push([sql, params]); return { rows: [] }; } }, { chainId: 5051, layer: 'rpc_tls', region: 'region-a', targetLabel: 'rpc', probedAt: NOW, ok: true, result: classifyTlsProbe(obs()) });
    expect(calls[0][0]).toContain('INSERT INTO skynet.pq_probe_results');
    expect(calls[0][1].slice(0, 6)).toEqual([5051, 'rpc_tls', 'region-a', 'rpc', NOW.toISOString(), true]);
    expect(JSON.parse(calls[0][1][6]).group).toBe(HYBRID_GROUP);
  });
  it('reads the latest row per target and region within the window, and maps it', async () => {
    const run = vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: [{ target_label: 'rpc', region: 'region-a', probed_at: new Date(at(2)), ok: true, result: classifyTlsProbe(obs()) }] }));
    const out = await latestProbes(5051, 'rpc_tls', run);
    expect(run.mock.calls[0]![0]).toContain('DISTINCT ON (target_label, region)');
    expect(run.mock.calls[0]![0]).toContain("interval '1 hour'");
    expect(run.mock.calls[0]![1]).toEqual([5051, 'rpc_tls']);
    expect(out).toEqual([{ targetLabel: 'rpc', region: 'region-a', probedAt: at(2), ok: true, result: classifyTlsProbe(obs()) }]);
  });
  it('prunes after 7 days', async () => {
    const q = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [], rowCount: 3 }));
    expect(await pruneProbes({ query: q })).toBe(3);
    expect(q.mock.calls[0]![1]).toEqual([7]);
  });
  it('migration 306 creates the table, the index and a matching down', () => {
    const up = fs.readFileSync(path.resolve(__dirname, '../../migrations/306_pq_probe_results.up.sql'), 'utf8');
    expect(up).toContain('CREATE TABLE IF NOT EXISTS skynet.pq_probe_results');
    expect(up).toMatch(/idx_pq_probe_results_chain_layer_time ON skynet\.pq_probe_results \(chain_id, layer, probed_at DESC\)/);
    expect(fs.readFileSync(path.resolve(__dirname, '../../migrations/306_pq_probe_results.down.sql'), 'utf8')).toContain('DROP TABLE IF EXISTS skynet.pq_probe_results');
  });
});

describe('PM2 app definition (config only, nothing is started)', () => {
  const load = (env: Record<string, string>) => {
    const keys = ['PQ_PROBE_ENABLED', 'PQ_PROBE_NODE', 'DATABASE_URL'];
    const saved = keys.map((k) => process.env[k]);
    for (const [k, v] of Object.entries({ DATABASE_URL: 'postgresql://localhost:5432/x', ...env })) process.env[k] = v;
    if (!('PQ_PROBE_ENABLED' in env)) delete process.env.PQ_PROBE_ENABLED;
    try {
      const p = path.resolve(__dirname, '../../ecosystem.config.js');
      delete require.cache[p];
      return (require(p) as { apps: any[] }).apps;
    } finally { keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i]!))); }
  };
  it('is off by default', () => { expect(load({}).map((a) => a.name)).not.toContain('skynet-pqprobe'); });
  it.each(['1', 'yes', 'TRUE', 'True', '', ' true', 'true ', 'false', 'on'])('PQ_PROBE_ENABLED=%j leaves it off (only exactly "true" turns it on)', (v) => {
    expect(load({ PQ_PROBE_ENABLED: v }).map((a) => a.name)).not.toContain('skynet-pqprobe');
  });
  it('PQ_PROBE_ENABLED=true turns it on', () => { expect(load({ PQ_PROBE_ENABLED: 'true' }).map((a) => a.name)).toContain('skynet-pqprobe'); });
  it('is a separate app under its own interpreter when enabled; the other apps keep theirs', () => {
    const apps = load({ PQ_PROBE_ENABLED: 'true', PQ_PROBE_NODE: '/opt/node24/bin/node' });
    const app = apps.find((a) => a.name === 'skynet-pqprobe');
    expect(app).toMatchObject({ interpreter: '/opt/node24/bin/node', args: ['pq-probe-worker.ts'], instances: 1, exec_mode: 'fork' });
    expect(app.script).toBe('node_modules/tsx/dist/cli.mjs');
    for (const a of apps.filter((x) => x.name !== 'skynet-pqprobe')) expect(a.interpreter).toBeUndefined();
    expect(fs.existsSync(path.resolve(__dirname, '../../pq-probe-worker.ts'))).toBe(true);
  });
});

// ── Integration tier: real sockets on the loopback name. Needs Node 24+ (OpenSSL 3.5) and the openssl binary. ──
const nodeMajor = Number(process.versions.node.split('.')[0]);
const hasOpenssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
describe.skipIf(nodeMajor < 24 || !hasOpenssl)('rpc_tls probe against local TLS servers (Node 24+)', () => {
  let cert: LoopbackCert;
  const closers: (() => void)[] = [];
  beforeAll(async () => { cert = await generateLoopbackCert(); });
  afterAll(() => { closers.forEach((c) => c()); });

  const serve = (opts: tls.TlsOptions): Promise<number> => new Promise((resolve) => {
    const s = tls.createServer({ key: cert.key, cert: cert.cert, ...opts }, (sock) => {
      sock.on('error', () => undefined);
      sock.on('data', () => { sock.end('HTTP/1.1 200 OK\r\nServer: Caddy\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'); });
    });
    s.listen(0, 'localhost', () => { closers.push(() => s.close()); resolve((s.address() as net.AddressInfo).port); });
  });
  const probeLocal = async (port: number, timeoutMs = 5000) => {
    const self = await runSelfTest();
    return classifyTlsProbe(await runTlsProbe(`https://localhost:${port}/`, self, { timeoutMs, ca: cert.cert }));
  };

  it('self-test passes on this runtime', async () => { expect(await runSelfTest()).toMatchObject({ ok: true }); });
  it('self-test fails closed when no loopback certificate can be made', async () => {
    expect(await runSelfTest({ generateCert: async () => { throw new Error('no openssl'); } })).toMatchObject({ ok: false, reason: 'could not create a loopback certificate' });
  });
  it('server offering X25519MLKEM768 only: PQ, classical-only clients refused, proxy fingerprint read', async () => {
    const r = await probeLocal(await serve({ ecdhCurve: HYBRID_GROUP, minVersion: 'TLSv1.3' }));
    expect(r).toMatchObject({ status: 'PQ', group: HYBRID_GROUP, protocol: 'TLSv1.3', classicalAccepted: false, scope: 'edge-proxy', terminator: 'Caddy', httpStatus: 200 });
    expect(r.certKey).toBe('ECDSA P-256');
  });
  it('server offering both: PQ and classical clients also accepted', async () => {
    const r = await probeLocal(await serve({ ecdhCurve: `${HYBRID_GROUP}:X25519`, minVersion: 'TLSv1.3' }));
    expect(r).toMatchObject({ status: 'PQ', classicalAccepted: true });
  });
  it('server offering X25519 only: Classical', async () => {
    const r = await probeLocal(await serve({ ecdhCurve: 'X25519', minVersion: 'TLSv1.3' }));
    expect(r).toMatchObject({ status: 'Classical', group: 'X25519' });
  });
  it('server limited to TLS 1.2: Unknown (handshake refused), not Classical', async () => {
    const r = await probeLocal(await serve({ maxVersion: 'TLSv1.2' }));
    expect(r.status).toBe('Unknown');
    expect(r.reason).toMatch(/^TLS probe failed: ERR_SSL_/);
  });
  it('server that accepts TCP and never answers: Unknown on timeout', async () => {
    const hang = net.createServer(() => undefined);
    const port = await new Promise<number>((res) => hang.listen(0, 'localhost', () => res((hang.address() as net.AddressInfo).port)));
    closers.push(() => hang.close());
    const r = await probeLocal(port, 300);
    expect(r).toMatchObject({ status: 'Unknown', reason: 'TLS probe failed: ETIMEDOUT' });
  });
  it('nothing listening: Unknown', async () => {
    const free = await new Promise<number>((res) => { const s = net.createServer(); s.listen(0, 'localhost', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
    const r = await probeLocal(free, 1000);
    expect(r.status).toBe('Unknown');
    expect(r.reason).toMatch(/^TLS probe failed: [A-Z_]+$/);
  });
});
