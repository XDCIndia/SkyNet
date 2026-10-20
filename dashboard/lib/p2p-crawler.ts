/**
 * P2P census crawler for XDC mainnet (issue #489).
 *
 * Strategy: devp2p discv4 ping/pong liveness probing. Every cycle the
 * crawler collects a bounded candidate set —
 *   1. the canonical XDC mainnet bootnodes (XinFin-Node bootnodes.list, or the
 *      XDC_BOOTNODES override) plus active rows of skynet.bootnodes (#1132),
 *   2. enodes recently reported by the SkyNet fleet (peer_snapshots),
 *   3. previously discovered peers due for re-probing (p2p_peers) —
 * then sends each a signed discv4 ping over UDP and waits for pongs. A peer
 * is "alive" when a cryptographically valid pong answers our ping hash.
 *
 * Defensive by design:
 *   - hard caps on candidates per cycle and send rate (default 20 pkt/s),
 *   - every inbound packet is hash- and signature-verified before use;
 *     anything malformed is dropped,
 *   - the node id stored is the key RECOVERED from the pong signature, never
 *     the id claimed by the candidate enode,
 *   - node-reported strings (client_version) are truncated and stripped of
 *     control characters; everything hits the DB via bound parameters,
 *   - no exploitation surface: we only send well-formed version-4 pings,
 *     exactly like any ordinary node joining the network.
 *
 * Not implemented (documented in docs/P2P-CRAWLER.md): findnode/neighbors
 * DHT walking and RLPx TCP handshakes (which would yield client_version from
 * the wire). client_version is correlated from peer_snapshots instead.
 */

import dgram from 'dgram';
import type { Pool } from 'pg';
import {
  buildPing,
  decodePacket,
  parsePong,
  generatePrivateKey,
  parseEnode,
  ipToBytes,
  PACKET_PONG,
} from './discv4';

// =============================================================================
// Bootnodes (canonical XinFin-Node mainnet list, github.com/XinFinOrg/XinFin-Node)
// =============================================================================

export const DEFAULT_BOOTNODES: readonly string[] = [
  'enode://874589626a2b4fd7c57202533315885815eba51dbc434db88bbbebcec9b22cf2a01eafad2fd61651306fe85321669a30b3f41112eca230137ded24b86e064ba8@5.189.144.192:30303',
  'enode://ccdef92053c8b9622180d02a63edffb3e143e7627737ea812b930eacea6c51f0c93a5da3397f59408c3d3d1a9a381f7e0b07440eae47314685b649a03408cfdd@37.60.243.5:30303',
  'enode://81edfecc3df6994679daf67858ae34c0ae91aac944a84b09171532b45ad0f5d0c896eb8c023df04eaa2db743f5fccdf18cf7e2d12120d37a2c142a3be0a348cd@38.102.87.174:30303',
  'enode://053ba696174e7f115e38f0e3963d0035ac20dc18e9a5c5873f9e90fe338d777f726d68d053c987416ec0bd97d4d818c59a8a23bc9ea854069ea2310846e27e7d@162.250.189.221:30303',
  'enode://b3ce1f8894af033cc2adbcb0836fe18d283af8574c451e385fd362165a6e5eded1b59b640c4d92048283bad9855721345a28ebaf28f66ace00a7134871d1e2a2@38.143.58.166:30303',
  'enode://938f2e3f409a12573e6da6460b6497c45e2bec393756b989b8874f647911cca39d0ffef8554a45698a8f21a7e870288beb638b3770537a12118e30bd6f9ae806@109.199.104.176:30303',
  'enode://f8848e405142b8e88f054fe85ac5e4a75cfd7e353aee7e66797719828d3d5aa2cd62f1355140c0852d3dcb2439a076234c77415ca701318ea1f69a496a0b4b32@109.123.232.199:30303',
  'enode://0857894c01314e75520fbdb7e37869666f230c8ab96c0e3067561077209e8f48a9cefb3a71c3c8094448629c152f22c2e5e66bb7ed2c38bfbd9f24941f571beb@103.7.54.103:30303',
  'enode://91e59fa1b034ae35e9f4e8a99cc6621f09d74e76a6220abb6c93b29ed41a9e1fc4e5b70e2c5fc43f883cffbdcd6f4f6cbc1d23af077f28c2aecc22403355d4b1@149.102.140.198:30304',
  'enode://c665260ee724b0cdd9cb084bc010b40a23224b2d3b1ddc996bb101165c9853fae6062bacd1c8357b00f1d049c74917d7edea387245eeaadf136a33b7d59163f1@152.114.192.194:30303',
  'enode://adc64a4de268bfd401b9eeb65c02028cfef3b1a954eb86e0ed04250daf8b8f46039d3568a20f50a3a7dd467dca836e81f599ef9442f96ddaca08b85ea49d2d9f@38.102.87.214:30303',
  'enode://952fc1680beb470933a1d4c27945d1315888806bd40dc4c2e720c9b64bb838114acf55ae9113ca7470bfb215162b26b6734f2d8e6cf07ac9a7810b15badce46b@38.49.212.98:30303',
  'enode://35c8de40d9d8952aa0a0f892dc866e59e20b0ba5ad2aa4cbde88043739fadc1bf0b36492032bce8f2b673f6e201480929e131ce103435fbf774d63215c258b1f@145.239.253.161:30303',
  'enode://766a2ca2b899e4f7b0d8dc0c15e32dc212030543feb6ed1cca981dd577b20b25094506d44343b9bb5840102716ab37d390731d5ca4fb41966a17109fe477d6ae@104.152.209.135:30303',
  'enode://55bb595b04759e545bb36b93c7f656524685bef692f06098f293a661bbd2b29b823db4d8a21c6d8757cf5111bfdb44dd22ecdeb6cf3531faa9ca0e928127320a@104.152.210.117:30303',
  'enode://b29fed5affa4ceda46e3a5ee8db1fe09fbddf98b92f94a0cf52e662701443c35e74ac854f009fcc23c5d8090baa406a8d3ebc10106ba2d284047682283c2aa59@209.209.8.252:30303',
  'enode://47c62b62194c98deab0de7d632451fa1cdced6992a985851655083c49ae76048df06e5fb0c2aaa8c2367e31186b8726526855337bfd843af273307e0abc7e17e@38.102.84.145:30303',
  'enode://4c77910fdd567184a7803da86be603680d161fa9ab4721890ac41ecd6696497da1c5d9076b74985a873900538cd32f94e86990f3197b4bf0a43923c6a42901f3@162.250.189.149:30303',
  'enode://7bb3e723a13254412cebe8d481de7afc053c2ce9d91e69aa7bffab6ff973fffff2b3c786838ca23376be8856239566a49970a7c08cd5dde7328f0beeb59a18fd@162.250.190.246:30303',
  'enode://53137ef0408a2e36804c95549e6e1cbd4b24c7fd713d08ce57390b08edf09f4de1ccd083e8e1dd01ad0ea1335c405f511e92e4db765575cb440da0ad49eac6b5@162.250.191.160:30303',
];

// =============================================================================
// Types
// =============================================================================

export type LogFn = (level: 'debug' | 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) => void;

export interface CrawlOptions {
  /** Overrides DEFAULT_BOOTNODES when provided. skynet.bootnodes rows are added on top. */
  bootnodes?: string[];
  /** skynet.bootnodes network to seed from. Default 'mainnet'. */
  bootnodeNetwork?: string;
  /** Max pings awaiting a pong at once; sending pauses above it. Default 50. */
  maxInFlight?: number;
  /** UDP socket factory; tests inject a fake transport. Default dgram udp4. */
  createSocket?: () => UdpTransport;
  /** Hard cap on probes per cycle. Default 250. */
  maxCandidates?: number;
  /** Delay between ping sends. Default 50ms (≈20 packets/sec). */
  sendIntervalMs?: number;
  /** How long to listen for pongs after the last ping. Default 5000ms. */
  pongWaitMs?: number;
  /** UDP port to bind. Default 0 (ephemeral). */
  listenPort?: number;
  /** Mark a peer dead after this many consecutive missed probes. Default 3. */
  missThreshold?: number;
  /** How far back peer_snapshots enodes are considered. Default 6h. */
  snapshotLookbackHours?: number;
  /** discv4 node key for this crawler. Random per boot when omitted. */
  privateKey?: Buffer;
}

/** The slice of dgram.Socket the prober uses (lets tests fake the network). */
export interface UdpTransport {
  on(event: 'message', cb: (msg: Buffer, rinfo: { address: string; port: number }) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  bind(port: number, cb: () => void): unknown;
  address(): { port: number } | string;
  send(msg: Buffer, port: number, address: string, cb: (err: Error | null) => void): unknown;
  close(): unknown;
}

export interface CrawlStats {
  candidates: number;
  probed: number;
  pongs: number;
  dbErrors: number;
  durationMs: number;
}

interface Candidate {
  nodeId: string; // '' when unknown
  enode: string | null;
  ip: string;
  udpPort: number;
  tcpPort: number;
  source: 'bootnode' | 'snapshot' | 'crawl';
  clientVersion: string | null;
}

interface PendingPing {
  pingHash: Buffer;
  sentAt: number;
  candidate: Candidate;
}

// =============================================================================
// Helpers
// =============================================================================

const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;

/** Truncate + strip control chars from a node-reported string. */
export function sanitizeClientVersion(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const cleaned = raw.replace(CONTROL_CHARS, '').trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : null;
}

function candidateKey(ip: string, udpPort: number): string {
  return `${ip}:${udpPort}`;
}

/**
 * Collect the bounded candidate set. Never throws — DB failures just reduce
 * the set to the bootnodes (fail-quiet, same contract as other workers).
 */
export async function collectCandidates(
  pool: Pool,
  opts: CrawlOptions,
  log: LogFn,
): Promise<Candidate[]> {
  const max = opts.maxCandidates ?? 250;
  const lookback = opts.snapshotLookbackHours ?? 6;
  const byKey = new Map<string, Candidate>();

  const add = (c: Candidate): void => {
    const key = candidateKey(c.ip, c.udpPort);
    if (!byKey.has(key)) byKey.set(key, c);
  };

  // 1. Bootnodes — always probed.
  for (const url of opts.bootnodes ?? DEFAULT_BOOTNODES) {
    try {
      const ep = parseEnode(url);
      ipToBytes(ep.ip); // validate before it ever reaches the DB or wire
      add({
        nodeId: ep.nodeId,
        enode: url,
        ip: ep.ip,
        udpPort: ep.udpPort,
        tcpPort: ep.tcpPort,
        source: 'bootnode',
        clientVersion: null,
      });
    } catch {
      log('warn', 'p2p_crawl_bad_bootnode', { enode: url.slice(0, 40) });
    }
  }

  // 1b. Bootnodes reported by the fleet (skynet.bootnodes, migration 231).
  // Fail-quiet: the table may not exist yet; static bootnodes still seed.
  try {
    const rows = await pool.query(
      `SELECT enode FROM skynet.bootnodes
       WHERE network = $1 AND is_active = true
       ORDER BY last_seen DESC
       LIMIT $2`,
      [opts.bootnodeNetwork ?? 'mainnet', max],
    );
    for (const row of rows.rows) {
      try {
        const ep = parseEnode(String(row.enode));
        ipToBytes(ep.ip);
        add({
          nodeId: ep.nodeId,
          enode: String(row.enode).slice(0, 300),
          ip: ep.ip,
          udpPort: ep.udpPort,
          tcpPort: ep.tcpPort,
          source: 'bootnode',
          clientVersion: null,
        });
      } catch {
        // skip malformed rows (e.g. hostnames or truncated enodes)
      }
    }
  } catch (err) {
    log('warn', 'p2p_crawl_bootnodes_query_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 2. Recently reported peers from the SkyNet fleet (peer_snapshots).
  try {
    const rows = await pool.query(
      `SELECT DISTINCT ON (COALESCE(peer_enode, remote_ip || ':' || remote_port))
              peer_enode, remote_ip, remote_port, client_version
       FROM skynet.peer_snapshots
       WHERE collected_at > NOW() - ($1 || ' hours')::interval
         AND remote_ip IS NOT NULL AND remote_port IS NOT NULL
       ORDER BY COALESCE(peer_enode, remote_ip || ':' || remote_port), collected_at DESC
       LIMIT $2`,
      [String(lookback), max],
    );
    for (const row of rows.rows) {
      try {
        let nodeId = '';
        let enode: string | null = null;
        let ip: string = row.remote_ip;
        let udpPort: number = row.remote_port;
        let tcpPort: number = row.remote_port;
        if (typeof row.peer_enode === 'string' && row.peer_enode.startsWith('enode://')) {
          const ep = parseEnode(row.peer_enode);
          nodeId = ep.nodeId;
          enode = row.peer_enode.slice(0, 300);
          ip = ep.ip;
          udpPort = ep.udpPort;
          tcpPort = ep.tcpPort;
        }
        ipToBytes(ip); // validate
        add({
          nodeId,
          enode,
          ip,
          udpPort,
          tcpPort,
          source: 'snapshot',
          clientVersion: sanitizeClientVersion(row.client_version),
        });
      } catch {
        // skip malformed snapshot rows
      }
    }
  } catch (err) {
    log('warn', 'p2p_crawl_snapshot_query_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 3. Known peers due for re-probing (least recently probed first).
  try {
    const rows = await pool.query(
      `SELECT node_id, enode, ip, udp_port, tcp_port, client_version
       FROM skynet.p2p_peers
       WHERE last_probed IS NULL
          OR last_probed < NOW() - INTERVAL '10 minutes'
       ORDER BY last_probed ASC NULLS FIRST
       LIMIT $1`,
      [max],
    );
    for (const row of rows.rows) {
      try {
        ipToBytes(row.ip);
        add({
          nodeId: typeof row.node_id === 'string' ? row.node_id : '',
          enode: typeof row.enode === 'string' ? row.enode : null,
          ip: row.ip,
          udpPort: row.udp_port,
          tcpPort: row.tcp_port,
          source: 'crawl',
          clientVersion: sanitizeClientVersion(row.client_version),
        });
      } catch {
        // skip rows with invalid IPs
      }
    }
  } catch (err) {
    // Table may not exist yet (migration 115 not applied) — bootnodes still work.
    log('warn', 'p2p_crawl_reprobe_query_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return Array.from(byKey.values()).slice(0, max);
}

// =============================================================================
// Probe engine
// =============================================================================

interface ProbeResult {
  candidate: Candidate;
  ok: boolean;
  rttMs: number | null;
  /** Node id recovered from the pong signature (authoritative). */
  recoveredNodeId: string | null;
}

/**
 * Ping every candidate and collect cryptographically valid pongs.
 * Resolves once the wait window closes; never rejects.
 */
export function probeCandidates(
  candidates: Candidate[],
  opts: CrawlOptions,
  log: LogFn,
): Promise<ProbeResult[]> {
  return new Promise((resolve) => {
    const sendInterval = opts.sendIntervalMs ?? 50;
    const pongWait = opts.pongWaitMs ?? 5000;
    const privKey = opts.privateKey ?? generatePrivateKey();

    const results = new Map<string, ProbeResult>(
      candidates.map((c) => [
        candidateKey(c.ip, c.udpPort),
        { candidate: c, ok: false, rttMs: null, recoveredNodeId: null },
      ]),
    );
    const pending = new Map<string, PendingPing>();

    const maxInFlight = Math.max(1, opts.maxInFlight ?? 50);
    const socket: UdpTransport = opts.createSocket ? opts.createSocket() : dgram.createSocket({ type: 'udp4', reuseAddr: false });
    let settled = false;
    let sendTimer: NodeJS.Timeout | null = null;
    let doneTimer: NodeJS.Timeout | null = null;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (sendTimer) clearInterval(sendTimer);
      if (doneTimer) clearTimeout(doneTimer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve(Array.from(results.values()));
    };

    socket.on('error', (err) => {
      log('error', 'p2p_crawl_socket_error', { error: err.message });
      finish();
    });

    socket.on('message', (msg, rinfo) => {
      try {
        const packet = decodePacket(msg); // throws on anything unauthenticated
        if (packet.type !== PACKET_PONG) return;
        const pong = parsePong(packet);
        const key = candidateKey(rinfo.address, rinfo.port);
        const pendingEntry = pending.get(key);
        if (!pendingEntry) return; // unsolicited pong — ignore
        if (!pong.pingHash.equals(pendingEntry.pingHash)) return; // not answering us
        results.set(key, {
          candidate: pendingEntry.candidate,
          ok: true,
          rttMs: Math.max(0, Math.round(Date.now() - pendingEntry.sentAt)),
          recoveredNodeId: packet.fromPubKey.toString('hex'),
        });
      } catch {
        // malformed/forged packet — drop silently
      }
    });

    socket.bind(opts.listenPort ?? 0, () => {
      const addr = socket.address();
      const local: { ip: string; udpPort: number; tcpPort: number } = {
        ip: '0.0.0.0',
        udpPort: typeof addr === 'object' && addr ? addr.port : 30303,
        tcpPort: typeof addr === 'object' && addr ? addr.port : 30303,
      };

      let idx = 0;
      sendTimer = setInterval(() => {
        if (idx < candidates.length) {
          // Concurrency cap: count pings still inside their pong window.
          const now = Date.now();
          let inFlight = 0;
          for (const [k, p] of pending) {
            if (!results.get(k)?.ok && now - p.sentAt < pongWait) inFlight++;
          }
          if (inFlight >= maxInFlight) return; // wait for pongs/timeouts
        }
        if (idx >= candidates.length) {
          if (sendTimer) clearInterval(sendTimer);
          if (doneTimer) clearTimeout(doneTimer); // replace the hard stop with the pong window
          doneTimer = setTimeout(finish, pongWait);
          return;
        }
        const c = candidates[idx++]!;
        try {
          const packet = buildPing(local, { ip: c.ip, udpPort: c.udpPort, tcpPort: c.tcpPort }, privKey);
          // The packet hash is what a valid pong must echo back.
          const pingHash = packet.subarray(0, 32);
          pending.set(candidateKey(c.ip, c.udpPort), {
            pingHash: Buffer.from(pingHash),
            sentAt: Date.now(),
            candidate: c,
          });
          socket.send(packet, c.udpPort, c.ip, (err) => {
            if (err) log('debug', 'p2p_crawl_send_failed', { error: err.message });
          });
        } catch (err) {
          log('debug', 'p2p_crawl_ping_build_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }, sendInterval);
      // Hard stop even if the interval never fires (e.g. empty candidate list
      // is handled on the first tick, but belt-and-braces for send stalls).
      // With the in-flight cap, sends can stall for up to a pong window per wave.
      doneTimer = setTimeout(
        finish,
        candidates.length * sendInterval + Math.ceil(candidates.length / maxInFlight) * pongWait + pongWait + 5000,
      );
    });
  });
}

// =============================================================================
// Persistence
// =============================================================================

async function persistResults(pool: Pool, results: ProbeResult[], missThreshold: number, log: LogFn): Promise<number> {
  let errors = 0;
  for (const r of results) {
    const nodeId = r.ok && r.recoveredNodeId ? r.recoveredNodeId : r.candidate.nodeId;
    try {
      await pool.query(
        `INSERT INTO skynet.p2p_peers
           (node_id, enode, ip, udp_port, tcp_port, client_version, source,
            alive, consecutive_misses, rtt_ms, last_seen, last_probed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
         ON CONFLICT (node_id, ip, udp_port) DO UPDATE SET
           enode = COALESCE(EXCLUDED.enode, skynet.p2p_peers.enode),
           client_version = COALESCE(EXCLUDED.client_version, skynet.p2p_peers.client_version),
           source = EXCLUDED.source,
           alive = CASE
             WHEN EXCLUDED.alive THEN TRUE
             WHEN skynet.p2p_peers.consecutive_misses + 1 >= $12 THEN FALSE
             ELSE skynet.p2p_peers.alive
           END,
           consecutive_misses = CASE WHEN EXCLUDED.alive THEN 0
                                     ELSE skynet.p2p_peers.consecutive_misses + 1 END,
           rtt_ms = COALESCE(EXCLUDED.rtt_ms, skynet.p2p_peers.rtt_ms),
           last_seen = COALESCE(EXCLUDED.last_seen, skynet.p2p_peers.last_seen),
           last_probed = NOW(),
           updated_at = NOW()`,
        [
          nodeId,
          r.candidate.enode,
          r.candidate.ip,
          r.candidate.udpPort,
          r.candidate.tcpPort,
          r.candidate.clientVersion,
          r.candidate.source,
          r.ok,
          r.ok ? 0 : 1,
          r.rttMs,
          r.ok ? new Date() : null,
          missThreshold,
        ],
      );
    } catch (err) {
      errors++;
      if (errors <= 3) {
        log('warn', 'p2p_crawl_upsert_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return errors;
}

// =============================================================================
// Public entry point
// =============================================================================

/**
 * Run one census cycle. Never throws — mirrors the fail-quiet contract of
 * runGeoEnrichCycle so the PM2 worker loop keeps running through DB or
 * network outages.
 */
export async function runCrawlCycle(pool: Pool, opts: CrawlOptions = {}, log: LogFn = () => {}): Promise<CrawlStats> {
  const started = Date.now();
  const stats: CrawlStats = { candidates: 0, probed: 0, pongs: 0, dbErrors: 0, durationMs: 0 };

  try {
    const candidates = await collectCandidates(pool, opts, log);
    stats.candidates = candidates.length;
    if (candidates.length === 0) {
      log('warn', 'p2p_crawl_no_candidates');
      return stats;
    }

    const results = await probeCandidates(candidates, opts, log);
    stats.probed = results.length;
    stats.pongs = results.filter((r) => r.ok).length;

    stats.dbErrors = await persistResults(pool, results, opts.missThreshold ?? 3, log);

    log('info', 'p2p_crawl_cycle_complete', {
      candidates: stats.candidates,
      pongs: stats.pongs,
      dbErrors: stats.dbErrors,
      durationMs: Date.now() - started,
    });
  } catch (err) {
    log('error', 'p2p_crawl_cycle_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    stats.durationMs = Date.now() - started;
  }
  return stats;
}
