/**
 * Tests for the pg_notify-driven realtime rebroadcast schedulers in
 * dashboard/ws-server.ts (RT-SERVER-1).
 *
 * ws-server.ts is a standalone script: it exports nothing, calls main() at
 * module scope and process.exit(1)s when DATABASE_URL is unset, so its
 * helpers cannot be imported directly. Following the pattern of
 * stats-channels.test.ts, this test extracts the scheduler region (delimited
 * by REGION:stats-notify-schedulers markers) from the source text,
 * transpiles it with the project's own TypeScript compiler and evaluates it
 * with stubbed wss/query/broadcast helpers. The tests therefore exercise the
 * REAL debounce code against fake timers; they fail loudly if the region
 * markers move, which is the intended drift guard.
 *
 * Contract covered:
 *  - stats_block notify      → rebroadcasts ONLY 'blocks', at most once a second
 *  - stats_node_update notify → rebroadcasts ONLY 'nodes' (with the R9 anon
 *    masked-IP variant) after a 500ms trailing debounce
 *  - the trailing debounce re-arms per notify but is max-wait capped so a
 *    continuous notify stream cannot starve the push
 *  - no connected clients → no view queries
 *  - source-level: one LISTEN connection serves BOTH channels (extended, not
 *    duplicated) and the ingest side fires the stats_node_update notify
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WS_SERVER_SRC = readFileSync(
  fileURLToPath(new URL('../../ws-server.ts', import.meta.url)),
  'utf8'
);
const INGEST_SRC = readFileSync(
  fileURLToPath(new URL('../../lib/ethstats-ingest.ts', import.meta.url)),
  'utf8'
);

interface Schedulers {
  scheduleStatsRebroadcast(): void;
  scheduleNodesRebroadcast(): void;
}

let schedulers: Schedulers;
let wssStub: { clients: { size: number } };
let getStatsNodesMock: Mock;
let getStatsNetworkMock: Mock;
let getStatsChartsMock: Mock;
let getManagedNodeKeysCachedMock: Mock;
let buildNodesMessageDataMock: Mock;
let buildBlocksMessageDataMock: Mock;
let broadcastToChannelMock: Mock;

beforeEach(() => {
  const start = WS_SERVER_SRC.indexOf('// REGION:stats-notify-schedulers:start');
  const end = WS_SERVER_SRC.indexOf('// REGION:stats-notify-schedulers:end');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(
      'ws-server.ts scheduler region markers not found — update the extractor in stats-node-notify.test.ts'
    );
  }
  const js = ts.transpileModule(WS_SERVER_SRC.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  wssStub = { clients: { size: 1 } };
  getStatsNodesMock = vi.fn().mockResolvedValue([{ name: 'n1' }]);
  getStatsNetworkMock = vi.fn().mockResolvedValue([{ chain_id: '50' }]);
  getStatsChartsMock = vi.fn().mockResolvedValue([]);
  // Refs #852/#837/#814: the nodes-channel schedulers now also fetch the
  // agent-managed (name, chain_id) key set — see getManagedNodeKeysCached()
  // in ws-server.ts — and pass it through to buildNodesMessageData.
  getManagedNodeKeysCachedMock = vi.fn().mockResolvedValue(new Set());
  buildNodesMessageDataMock = vi.fn(
    (nodes: unknown, network: unknown, mask?: boolean) => ({ nodes, network, masked: !!mask })
  );
  buildBlocksMessageDataMock = vi.fn(() => ({ charts: {} }));
  broadcastToChannelMock = vi.fn();

  const factory = new Function(
    'wss',
    'getStatsNodes',
    'getStatsNetwork',
    'getStatsCharts',
    'getManagedNodeKeysCached',
    'buildNodesMessageData',
    'buildBlocksMessageData',
    'buildBlocksDataReusingTopMiners',
    'broadcastToChannel',
    'jsonLog',
    'safeForLog',
    `${js}\nreturn { scheduleStatsRebroadcast, scheduleNodesRebroadcast };`
  );
  const jsonLog = vi.fn();
  const safeForLog = (s: string) => s;
  const buildBlocksDataReusingTopMiners = vi.fn(() => ({ charts: {} }));
  schedulers = factory(
    wssStub,
    getStatsNodesMock,
    getStatsNetworkMock,
    getStatsChartsMock,
    getManagedNodeKeysCachedMock,
    buildNodesMessageDataMock,
    buildBlocksMessageDataMock,
    buildBlocksDataReusingTopMiners,
    broadcastToChannelMock,
    jsonLog,
    safeForLog
  ) as Schedulers;

  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// =============================================================================
// stats_block path (pre-existing behavior — regression guard)
// =============================================================================

describe('scheduleStatsRebroadcast (stats_block)', () => {
  it('rebroadcasts ONLY the blocks channel, at most once a second', async () => {
    schedulers.scheduleStatsRebroadcast();
    await vi.advanceTimersByTimeAsync(999);
    expect(broadcastToChannelMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(broadcastToChannelMock).toHaveBeenCalledTimes(1);
    expect(broadcastToChannelMock.mock.calls[0]![1]).toBe('blocks');
  });

  it('coalesces a block burst into a single push', async () => {
    schedulers.scheduleStatsRebroadcast();
    schedulers.scheduleStatsRebroadcast();
    schedulers.scheduleStatsRebroadcast();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    expect(broadcastToChannelMock).toHaveBeenCalledTimes(1);
  });
});

// =============================================================================
// stats_node_update path (RT-SERVER-1)
// =============================================================================

describe('scheduleNodesRebroadcast (stats_node_update)', () => {
  it('rebroadcasts ONLY the nodes channel after the 500ms trailing debounce', async () => {
    schedulers.scheduleNodesRebroadcast();
    await vi.advanceTimersByTimeAsync(499);
    expect(broadcastToChannelMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(broadcastToChannelMock).toHaveBeenCalledTimes(1);
    const call = broadcastToChannelMock.mock.calls[0]!;
    expect(call[1]).toBe('nodes');
    // blocks/charts data is never queried or pushed on this path
    expect(getStatsChartsMock).not.toHaveBeenCalled();
    expect(buildBlocksMessageDataMock).not.toHaveBeenCalled();
  });

  it('sends the R9 anon variant (masked IPs) alongside the full frame', async () => {
    schedulers.scheduleNodesRebroadcast();
    await vi.advanceTimersByTimeAsync(500);
    const call = broadcastToChannelMock.mock.calls[0]!;
    // buildNodesMessageData invoked twice: full + maskIps=true
    expect(buildNodesMessageDataMock).toHaveBeenCalledTimes(2);
    expect(buildNodesMessageDataMock.mock.calls[1]![2]).toBe(true);
    expect(call[3]).toEqual(expect.objectContaining({ masked: true }));
  });

  it('is a true trailing debounce — each notify re-arms the 500ms timer', async () => {
    schedulers.scheduleNodesRebroadcast(); // t=0
    await vi.advanceTimersByTimeAsync(200);
    schedulers.scheduleNodesRebroadcast(); // t=200 re-arms → fire at 700
    await vi.advanceTimersByTimeAsync(200);
    schedulers.scheduleNodesRebroadcast(); // t=400 re-arms → fire at 900
    await vi.advanceTimersByTimeAsync(499); // t=899
    expect(broadcastToChannelMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); // t=900
    expect(broadcastToChannelMock).toHaveBeenCalledTimes(1);
  });

  it('max-wait cap: a continuous notify stream still gets pushed', async () => {
    // Notifies every 300ms (faster than the 500ms debounce) keep re-arming;
    // the 2s max-wait cap forces a push.
    schedulers.scheduleNodesRebroadcast(); // armed at t=0
    for (let t = 300; t <= 2400; t += 300) {
      await vi.advanceTimersByTimeAsync(300);
      schedulers.scheduleNodesRebroadcast();
    }
    // At t=2400 the cap stopped re-arming; the pending fire lands by
    // armedAt + MAX_WAIT(2000) + DEBOUNCE(500) = t=2500 worst case.
    await vi.advanceTimersByTimeAsync(200); // t=2600
    expect(broadcastToChannelMock).toHaveBeenCalledTimes(1);
    expect(broadcastToChannelMock.mock.calls[0]![1]).toBe('nodes');
  });

  it('queries only the nodes views (v_stats_nodes + v_stats_network)', async () => {
    schedulers.scheduleNodesRebroadcast();
    await vi.advanceTimersByTimeAsync(500);
    expect(getStatsNodesMock).toHaveBeenCalledTimes(1);
    expect(getStatsNetworkMock).toHaveBeenCalledTimes(1);
    expect(getStatsChartsMock).not.toHaveBeenCalled();
  });

  it('skips the view queries entirely when no clients are connected', async () => {
    wssStub.clients.size = 0;
    schedulers.scheduleNodesRebroadcast();
    await vi.advanceTimersByTimeAsync(2000);
    expect(getStatsNodesMock).not.toHaveBeenCalled();
    expect(getStatsNetworkMock).not.toHaveBeenCalled();
    expect(broadcastToChannelMock).not.toHaveBeenCalled();
  });

  it('is independent from the block scheduler — both can be pending', async () => {
    schedulers.scheduleStatsRebroadcast();
    schedulers.scheduleNodesRebroadcast();
    await vi.advanceTimersByTimeAsync(500);
    await Promise.resolve();
    expect(broadcastToChannelMock).toHaveBeenCalledTimes(1);
    expect(broadcastToChannelMock.mock.calls[0]![1]).toBe('nodes');
    await vi.advanceTimersByTimeAsync(500);
    await Promise.resolve();
    expect(broadcastToChannelMock).toHaveBeenCalledTimes(2);
    expect(broadcastToChannelMock.mock.calls[1]![1]).toBe('blocks');
  });
});

// =============================================================================
// Source-level contracts (listener wiring + ingest notify)
// =============================================================================

describe('ws-server LISTEN wiring (source contract)', () => {
  it('LISTENs on both stats channels', () => {
    expect(WS_SERVER_SRC).toContain('LISTEN stats_block');
    expect(WS_SERVER_SRC).toContain('LISTEN stats_node_update');
  });

  it('uses a single dedicated LISTEN connection — extended, not duplicated', () => {
    const clientCount = WS_SERVER_SRC.split('new Client(').length - 1;
    expect(clientCount).toBe(1);
  });

  it('routes notifications by channel', () => {
    expect(WS_SERVER_SRC).toContain("msg.channel === 'stats_node_update'");
  });
});

describe('ethstats-ingest notify (source contract)', () => {
  it('fires pg_notify on the stats_node_update channel', () => {
    expect(INGEST_SRC).toContain("pg_notify('stats_node_update'");
  });
});
