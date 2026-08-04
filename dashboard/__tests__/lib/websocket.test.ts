import { describe, it, expect, vi, beforeEach } from 'vitest';

// #965 follow-up: connectAllNodeWS()/connectNodeWS() connect to skynet.nodes'
// ws_url — a DB-sourced, node-supplied value — with a real host-screening
// check (wsHostError() -> lib/public-host.ts's hostValidationError(), the
// SAME function node registration and replication sinks already use). These
// tests drive the REAL guard: only the 'ws' transport and the DB query are
// mocked, never lib/public-host.ts or the guard logic itself.

const wsCtor = vi.fn();

vi.mock('ws', () => ({
  default: class MockWebSocket {
    url: string;
    private handlers: Record<string, Function[]> = {};
    constructor(url: string) {
      wsCtor(url);
      this.url = url;
    }
    on(event: string, cb: Function) {
      (this.handlers[event] ??= []).push(cb);
      return this;
    }
  },
}));

const queryMock = vi.fn();
vi.mock('@/lib/db', () => ({
  query: (...args: unknown[]) => queryMock(...args),
}));

import { connectAllNodeWS, connectNodeWS, getDirectWSBridgeStats } from '@/lib/websocket';

function rows(entries: Array<{ id: string; name: string; ws_url: string }>) {
  return { rows: entries };
}

describe('WebSocket bridge ws_url host screening (#965 follow-up)', () => {
  beforeEach(() => {
    wsCtor.mockClear();
    queryMock.mockReset();
  });

  it('refuses a ws_url pointing at loopback', async () => {
    queryMock.mockResolvedValue(
      rows([{ id: 'node-loopback-1', name: 'loopback-node', ws_url: 'ws://127.0.0.1:8546' }])
    );
    await connectAllNodeWS();
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('refuses a ws_url pointing at the cloud metadata address', async () => {
    queryMock.mockResolvedValue(
      rows([{ id: 'node-metadata-1', name: 'metadata-node', ws_url: 'ws://169.254.169.254/latest/meta-data/' }])
    );
    await connectAllNodeWS();
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('refuses a ws_url pointing at a private RFC1918 range', async () => {
    queryMock.mockResolvedValue(
      rows([{ id: 'node-private-1', name: 'private-node', ws_url: 'ws://10.0.0.5:8546' }])
    );
    await connectAllNodeWS();
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('still connects to a legitimate public ws_url', async () => {
    queryMock.mockResolvedValue(
      rows([{ id: 'node-public-1', name: 'public-node', ws_url: 'ws://65.21.71.4:8546' }])
    );
    await connectAllNodeWS();
    expect(wsCtor).toHaveBeenCalledTimes(1);
    expect(wsCtor).toHaveBeenCalledWith('ws://65.21.71.4:8546');
  });

  it('screens each row independently: bad hosts refused, good hosts connected, in the same batch', async () => {
    queryMock.mockResolvedValue(
      rows([
        { id: 'node-mixed-bad', name: 'bad', ws_url: 'ws://192.168.1.1:8546' },
        { id: 'node-mixed-good', name: 'good', ws_url: 'ws://65.21.71.5:8546' },
      ])
    );
    await connectAllNodeWS();
    expect(wsCtor).toHaveBeenCalledTimes(1);
    expect(wsCtor).toHaveBeenCalledWith('ws://65.21.71.5:8546');
  });

  it('connectNodeWS() directly refuses wss:// loopback too (scheme-agnostic)', () => {
    connectNodeWS('node-wss-loop', 'wss-loopback', 'wss://127.0.0.1:8546');
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('does not register a connection for a refused host', async () => {
    queryMock.mockResolvedValue(
      rows([{ id: 'node-refused-stats', name: 'refused', ws_url: 'ws://169.254.169.254/' }])
    );
    await connectAllNodeWS();
    const stats = getDirectWSBridgeStats();
    expect(stats.nodeIds).not.toContain('node-refused-stats');
  });
});
