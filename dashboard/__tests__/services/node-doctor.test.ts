import { describe, it, expect, beforeEach } from 'vitest';
import { diagnoseNode } from '@/services/node-doctor';
import { mockQuery } from '@/lib/test-utils';

const baseNode = {
  id: 'node-1',
  name: 'node-one',
  block_height: 100,
  peer_count: 10,
  last_seen: new Date().toISOString(),
};

function mockDb(nodeRows: any[] = [baseNode], alertRows: any[] = []) {
  mockQuery.mockImplementation((sql: string) => {
    if (sql.includes('skynet.nodes')) return Promise.resolve({ rows: nodeRows });
    if (sql.includes('skynet.alerts')) return Promise.resolve({ rows: alertRows });
    return Promise.resolve({ rows: [] });
  });
}

describe('node-doctor: diagnoseNode', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('queries skynet.nodes and skynet.alerts with schema prefixes', async () => {
    mockDb();
    await diagnoseNode('node-1');

    const sqlCalls = mockQuery.mock.calls.map((c: any[]) => c[0] as string);
    expect(sqlCalls[0]).toContain('FROM skynet.nodes');
    expect(sqlCalls[1]).toContain('FROM skynet.alerts');
    expect(sqlCalls.join(' ')).not.toMatch(/FROM (nodes|alerts)\b/);
  });

  it('throws when the node does not exist', async () => {
    mockDb([]);
    await expect(diagnoseNode('missing')).rejects.toThrow('Node not found');
  });

  it('reports healthy when no alerts and the node is fresh', async () => {
    mockDb();
    const d = await diagnoseNode('node-1');
    expect(d.status).toBe('healthy');
    expect(d.nodeId).toBe('node-1');
  });

  it('detects divergence via alerts.rule_type', async () => {
    mockDb([baseNode], [{ rule_type: 'divergence' }]);
    const d = await diagnoseNode('node-1');
    expect(d.status).toBe('critical');
    expect(d.narrative).toContain('divergence');
  });

  it('detects sync_stall via alerts.rule_type', async () => {
    mockDb([baseNode], [{ rule_type: 'sync_stall' }]);
    const d = await diagnoseNode('node-1');
    expect(d.status).toBe('warning');
    expect(d.narrative).toContain('stopped syncing');
  });

  it('reports critical when the node is offline >5 minutes', async () => {
    mockDb([{ ...baseNode, last_seen: new Date(Date.now() - 10 * 60000).toISOString() }]);
    const d = await diagnoseNode('node-1');
    expect(d.status).toBe('critical');
    expect(d.narrative).toContain('offline');
  });

  it('warns on low peer count', async () => {
    mockDb([{ ...baseNode, peer_count: 1 }]);
    const d = await diagnoseNode('node-1');
    expect(d.status).toBe('warning');
    expect(d.narrative).toContain('peer count dropped');
  });
});
