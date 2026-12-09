/**
 * rpc_tls probe self-test: can THIS runtime offer and report the hybrid group?
 * Node 22 and node:20-alpine ship OpenSSL 3.0 and cannot. Without this check a downgraded runtime would negotiate X25519
 * with a real PQ endpoint and the probe would read it as Classical. A failed self-test makes every result Unknown instead.
 *
 * It starts an in-process TLS server on the loopback name with `ecdhCurve: X25519MLKEM768`, connects a client that offers the
 * same group, and checks the negotiated group. The server needs a throwaway certificate; Node cannot create one, so it is
 * generated with the `openssl` binary into a private temp dir and deleted straight away. No network beyond loopback.
 */
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HYBRID_GROUP, type SelfTestObs } from './classify';

const run = promisify(execFile);

export interface LoopbackCert { key: string; cert: string }

export async function generateLoopbackCert(): Promise<LoopbackCert> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pq-probe-'));
  try {
    await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-subj', '/CN=localhost', '-days', '1'], { timeout: 10_000 });
    return { key: await readFile(path.join(dir, 'k.pem'), 'utf8'), cert: await readFile(path.join(dir, 'c.pem'), 'utf8') };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface SelfTestOptions {
  /** Test seam: replace the certificate source. */
  generateCert?: () => Promise<LoopbackCert>;
  timeoutMs?: number;
}

export async function runSelfTest(opts: SelfTestOptions = {}): Promise<SelfTestObs> {
  const nodeVersion = process.version;
  const fail = (reason: string): SelfTestObs => ({ ok: false, reason, nodeVersion });
  try { tls.createSecureContext({ ecdhCurve: HYBRID_GROUP, minVersion: 'TLSv1.3' }); }
  catch { return fail('runtime rejects the hybrid group'); }
  let cert: LoopbackCert;
  try { cert = await (opts.generateCert ?? generateLoopbackCert)(); }
  catch { return fail('could not create a loopback certificate'); }
  const timeoutMs = opts.timeoutMs ?? 5000;
  return new Promise<SelfTestObs>((resolve) => {
    let client: tls.TLSSocket | undefined;
    let done = false;
    const server = tls.createServer({ key: cert.key, cert: cert.cert, ecdhCurve: HYBRID_GROUP, minVersion: 'TLSv1.3' }, (s) => { s.on('error', () => undefined); s.end(); });
    const finish = (r: SelfTestObs) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client?.destroy();
      server.close(() => resolve(r));
      // close() waits for open connections; destroyed above, but never hang the probe on it.
      setTimeout(() => resolve(r), 250).unref();
    };
    const timer = setTimeout(() => finish(fail('loopback handshake timed out')), timeoutMs);
    server.on('error', () => finish(fail('loopback server error')));
    server.listen(0, 'localhost', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return finish(fail('loopback server has no port'));
      client = tls.connect({ host: 'localhost', port: addr.port, ecdhCurve: HYBRID_GROUP, minVersion: 'TLSv1.3', rejectUnauthorized: false }, () => {
        const group = client!.getEphemeralKeyInfo() as { name?: string };
        finish(group?.name === HYBRID_GROUP ? { ok: true, nodeVersion } : fail(`loopback negotiated ${group?.name ?? 'an unknown group'}`));
      });
      client.on('error', () => finish(fail('loopback handshake failed')));
    });
  });
}
