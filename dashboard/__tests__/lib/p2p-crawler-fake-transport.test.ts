/**
 * #1132: crawler seeding + probing against a fake UDP transport (no sockets).
 */
import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  collectCandidates,
  runCrawlCycle,
  DEFAULT_BOOTNODES,
  type UdpTransport,
} from '@/lib/p2p-crawler';
import {
  decodePacket,
  parsePing,
  encodePacket,
  generatePrivateKey,
  privateKeyToPublicKey,
  PACKET_PONG,
} from '@/lib/discv4';

const enode = (ip: string, port = 30303) =>
  `enode://${privateKeyToPublicKey(generatePrivateKey()).toString('hex')}@${ip}:${port}`;

function fakePool(handlers: { bootnodes?: string[] | Error }) {
  const upserts: unknown[][] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('skynet.bootnodes')) {
      if (handlers.bootnodes instanceof Error) throw handlers.bootnodes;
      return { rows: (handlers.bootnodes ?? []).map((e) => ({ enode: e })) };
    }
    if (sql.includes('INSERT INTO skynet.p2p_peers')) {
      upserts.push(params);
      return { rows: [] };
    }
    return { rows: [] }; // peer_snapshots / p2p_peers re-probe
  });
  return { pool: { query } as unknown as Pool, upserts, query };
}

/** Fake transport: answers pings to `aliveIps` with a signed pong. */
function fakeTransport(aliveIps: Set<string>) {
  const key = generatePrivateKey();
  const sent: Array<{ ip: string; at: number }> = [];
  let onMsg: (m: Buffer, r: { address: string; port: number }) => void = () => {};
  const socket = {
    on(event: string, cb: any) {
      if (event === 'message') onMsg = cb;
    },
    bind: (_p: number, cb: () => void) => void setImmediate(cb),
    address: () => ({ port: 40000 }),
    send(msg: Buffer, port: number, ip: string, cb: (e: Error | null) => void) {
      sent.push({ ip, at: Date.now() });
      cb(null);
      if (!aliveIps.has(ip)) return;
      const packet = decodePacket(msg);
      const ping = parsePing(packet);
      const pong = encodePacket(
        PACKET_PONG,
        [[Buffer.from([8, 8, 8, 8]), ping.to.udpPort, ping.to.tcpPort], packet.hash, Math.floor(Date.now() / 1000) + 60],
        key,
      );
      setImmediate(() => onMsg(pong, { address: ip, port }));
    },
    close: () => {},
  } as unknown as UdpTransport;
  return { socket, sent, nodeId: privateKeyToPublicKey(key).toString('hex') };
}

describe('collectCandidates seed order (#1132)', () => {
  it('seeds static bootnodes first, then skynet.bootnodes rows, deduped by ip:port', async () => {
    const staticNode = enode('1.1.1.1');
    const dbNode = enode('2.2.2.2');
    const { pool } = fakePool({ bootnodes: [dbNode, enode('1.1.1.1')] });
    const c = await collectCandidates(pool, { bootnodes: [staticNode] }, () => {});
    expect(c.map((x) => x.ip)).toEqual(['1.1.1.1', '2.2.2.2']);
    expect(c.every((x) => x.source === 'bootnode')).toBe(true);
    expect(c[0]!.enode).toBe(staticNode);
  });

  it('falls back to DEFAULT_BOOTNODES and survives a missing skynet.bootnodes table', async () => {
    const { pool } = fakePool({ bootnodes: new Error('relation "skynet.bootnodes" does not exist') });
    const log = vi.fn();
    const c = await collectCandidates(pool, {}, log);
    expect(c.length).toBeGreaterThan(0);
    expect(c.length).toBeLessThanOrEqual(DEFAULT_BOOTNODES.length);
    expect(log).toHaveBeenCalledWith('warn', 'p2p_crawl_bootnodes_query_failed', expect.anything());
  });

  it('skips malformed skynet.bootnodes rows and queries only the configured network', async () => {
    const { pool, query } = fakePool({ bootnodes: ['enode://nope', 'garbage', enode('3.3.3.3')] });
    const c = await collectCandidates(pool, { bootnodes: [], bootnodeNetwork: 'apothem' }, () => {});
    expect(c.map((x) => x.ip)).toEqual(['3.3.3.3']);
    const call = query.mock.calls.find((x) => String(x[0]).includes('skynet.bootnodes'))!;
    expect(call[1]![0]).toBe('apothem');
  });
});

describe('runCrawlCycle over a fake transport (#1132)', () => {
  it('writes one p2p_peers row per probed bootnode with pong results', async () => {
    const alive = enode('4.4.4.4');
    const dead = enode('5.5.5.5');
    const { pool, upserts } = fakePool({ bootnodes: [] });
    const t = fakeTransport(new Set(['4.4.4.4']));
    const stats = await runCrawlCycle(
      pool,
      { bootnodes: [alive, dead], sendIntervalMs: 1, pongWaitMs: 40, createSocket: () => t.socket },
      () => {},
    );
    expect(stats).toMatchObject({ candidates: 2, probed: 2, pongs: 1, dbErrors: 0 });
    expect(upserts).toHaveLength(2);
    const byIp = Object.fromEntries(upserts.map((p) => [p[2] as string, p]));
    expect(byIp['4.4.4.4']![0]).toBe(t.nodeId); // id recovered from the pong signature
    expect(byIp['4.4.4.4']![7]).toBe(true);
    expect(byIp['5.5.5.5']![7]).toBe(false);
  });

  it('caps pings in flight', async () => {
    const nodes = ['6.0.0.1', '6.0.0.2', '6.0.0.3', '6.0.0.4'].map((ip) => enode(ip));
    const { pool } = fakePool({ bootnodes: [] });
    const t = fakeTransport(new Set());
    const run = runCrawlCycle(
      pool,
      { bootnodes: nodes, sendIntervalMs: 1, pongWaitMs: 120, maxInFlight: 2, createSocket: () => t.socket },
      () => {},
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(t.sent).toHaveLength(2); // third waits for the first pong window to lapse
    const stats = await run;
    expect(t.sent).toHaveLength(4);
    expect(stats.probed).toBe(4);
  });
});
