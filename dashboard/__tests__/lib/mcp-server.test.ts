/**
 * Tests for the #636 MCP server core (lib/mcp-server.ts): JSON-RPC 2.0
 * dispatch (initialize, ping, tools/list, tools/call, notifications,
 * batches, error codes) and the read-only tool implementations against a
 * mocked DB layer.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  callTool,
  clampLimit,
  handleMcpMessage,
  handleMcpPayload,
  listTools,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
} from '@/lib/mcp-server';
import { mockQuery } from '@/lib/test-utils';

function rpc(method: string, params?: unknown, id: unknown = 1) {
  return { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
}

describe('MCP protocol dispatch (#636)', () => {
  it('initialize returns protocol version, capabilities and server info', async () => {
    const res = await handleMcpMessage(rpc('initialize', { protocolVersion: '2024-11-05' }));
    expect(res?.error).toBeUndefined();
    const result = res?.result as any;
    expect(result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(result.serverInfo.name).toBe(MCP_SERVER_NAME);
    expect(result.capabilities.tools).toBeDefined();
    expect(result.instructions).toContain('SkyNet');
  });

  it('ping returns an empty result', async () => {
    const res = await handleMcpMessage(rpc('ping'));
    expect(res?.result).toEqual({});
  });

  it('tools/list returns the full read-only manifest with schemas', async () => {
    const res = await handleMcpMessage(rpc('tools/list'));
    const tools = (res?.result as any).tools;
    expect(tools.map((t: any) => t.name)).toEqual([
      'skynet_get_network_summary',
      'skynet_list_nodes',
      'skynet_get_node',
      'skynet_list_alerts',
      'skynet_get_alert_stats',
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.description.length).toBeGreaterThan(20);
    }
  });

  it('resources/list and prompts/list return empty collections', async () => {
    expect(((await handleMcpMessage(rpc('resources/list')))?.result as any).resources).toEqual([]);
    expect(((await handleMcpMessage(rpc('prompts/list')))?.result as any).prompts).toEqual([]);
  });

  it('unknown methods return -32601', async () => {
    const res = await handleMcpMessage(rpc('tools/execute'));
    expect(res?.error?.code).toBe(RPC_METHOD_NOT_FOUND);
    expect(res?.error?.message).toContain('tools/execute');
  });

  it('malformed envelopes return -32600 with a null id', async () => {
    for (const bad of [null, 42, 'x', { jsonrpc: '1.0', method: 'ping' }, { jsonrpc: '2.0' }]) {
      const res = await handleMcpMessage(bad);
      expect(res?.error?.code).toBe(RPC_INVALID_REQUEST);
      expect(res?.id).toBeNull();
    }
  });

  it('notifications (no id) produce no response', async () => {
    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'ping' })).toBeNull();
  });

  it('batches return one response per request and skip notifications', async () => {
    const res = await handleMcpPayload([
      rpc('ping', undefined, 1),
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      rpc('nope/method', undefined, 3),
    ]);
    expect(Array.isArray(res)).toBe(true);
    const arr = res as any[];
    expect(arr).toHaveLength(2);
    expect(arr[0].id).toBe(1);
    expect(arr[1].id).toBe(3);
    expect(arr[1].error.code).toBe(RPC_METHOD_NOT_FOUND);
  });

  it('notification-only batches return null (HTTP 202)', async () => {
    expect(await handleMcpPayload([{ jsonrpc: '2.0', method: 'notifications/initialized' }])).toBeNull();
  });

  it('empty batches return -32600', async () => {
    const res = (await handleMcpPayload([])) as any;
    expect(res.error.code).toBe(RPC_INVALID_REQUEST);
  });
});

describe('tools/call validation (#636)', () => {
  it('requires params.name', async () => {
    const res = await handleMcpMessage(rpc('tools/call', { arguments: {} }));
    expect(res?.error?.code).toBe(RPC_INVALID_PARAMS);
  });

  it('requires arguments to be an object when present', async () => {
    const res = await handleMcpMessage(rpc('tools/call', { name: 'skynet_list_nodes', arguments: 'x' }));
    expect(res?.error?.code).toBe(RPC_INVALID_PARAMS);
  });

  it('rejects unknown tools with -32602', async () => {
    const res = await handleMcpMessage(rpc('tools/call', { name: 'skynet_drop_database' }));
    expect(res?.error?.code).toBe(RPC_INVALID_PARAMS);
    expect(res?.error?.message).toContain('Unknown tool');
  });

  it('rejects invalid enum arguments with -32602', async () => {
    const res = await handleMcpMessage(
      rpc('tools/call', { name: 'skynet_list_alerts', arguments: { severity: 'catastrophic' } }),
    );
    expect(res?.error?.code).toBe(RPC_INVALID_PARAMS);
    expect(res?.error?.message).toContain('severity');
  });
});

describe('clampLimit (#636)', () => {
  it('applies fallback for absent or invalid values and clamps the upper bound', () => {
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit(null)).toBe(50);
    expect(clampLimit('10')).toBe(50);
    expect(clampLimit(0)).toBe(50);
    expect(clampLimit(10.5)).toBe(50);
    expect(clampLimit(10)).toBe(10);
    expect(clampLimit(10_000)).toBe(200);
    expect(clampLimit(10_000, 24, 720)).toBe(720);
  });
});

describe('tool implementations (#636)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('skynet_get_network_summary aggregates fleet and alert queries', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total_nodes: 3, active_nodes: 3, max_block_height: '100' }] })
      .mockResolvedValueOnce({ rows: [{ status: 'online', count: 3 }] })
      .mockResolvedValueOnce({ rows: [{ role: 'masternode', count: 2 }] })
      .mockResolvedValueOnce({ rows: [{ client_type: 'geth', count: 3 }] })
      .mockResolvedValueOnce({ rows: [{ severity: 'warning', count: 1 }] });

    const result = await callTool('skynet_get_network_summary', {});
    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0]!.text);
    expect(payload.totals.total_nodes).toBe(3);
    expect(payload.nodesByStatus).toHaveLength(1);
    expect(payload.activeAlertsBySeverity[0].severity).toBe('warning');
    expect(mockQuery).toHaveBeenCalledTimes(5);
  });

  it('skynet_get_network_summary binds the optional network filter as a parameter', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await callTool('skynet_get_network_summary', { network: 'mainnet' });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('network = $1');
    expect(params).toEqual(['mainnet']);
  });

  it('skynet_list_nodes passes validated filters and clamped limit', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'n1' }] });
    const result = await callTool('skynet_list_nodes', {
      role: 'masternode',
      status: 'online',
      limit: 5000,
    });
    expect(result.isError).toBeUndefined();
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.nodes');
    expect(params).toEqual(['masternode', 'online', null, 200]);
    expect(JSON.parse(result.content[0]!.text).count).toBe(1);
  });

  it('skynet_list_nodes rejects an invalid role', async () => {
    await expect(callTool('skynet_list_nodes', { role: 'admin' })).rejects.toThrow('Invalid role');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('skynet_get_node requires exactly one of id/name and validates UUIDs', async () => {
    await expect(callTool('skynet_get_node', {})).rejects.toThrow('exactly one');
    await expect(callTool('skynet_get_node', { id: 'x', name: 'y' })).rejects.toThrow('exactly one');
    await expect(callTool('skynet_get_node', { id: 'not-a-uuid' })).rejects.toThrow('UUID');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('skynet_get_node looks up by name and returns a tool error when missing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const missing = await callTool('skynet_get_node', { name: 'ghost' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain('ghost');

    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'n1', name: 'xdc-mn-1' }] });
    const found = await callTool('skynet_get_node', { name: 'xdc-mn-1' });
    expect(found.isError).toBeUndefined();
    expect(JSON.parse(found.content[0]!.text).node.name).toBe('xdc-mn-1');
  });

  it('skynet_list_alerts defaults to active alerts and binds filters', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 7, severity: 'critical' }] });
    const result = await callTool('skynet_list_alerts', { severity: 'critical' });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.alerts');
    expect(params).toEqual(['critical', 'active', null, 50]);
    expect(JSON.parse(result.content[0]!.text).alerts[0].id).toBe(7);
  });

  it('skynet_get_alert_stats clamps the window and parameterizes the interval', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ severity: 'info', status: 'resolved', count: 4 }] });
    const result = await callTool('skynet_get_alert_stats', { hours: 99999 });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('make_interval(hours => $1::int)');
    expect(params).toEqual([720]);
    expect(JSON.parse(result.content[0]!.text).windowHours).toBe(720);
  });

  it('DB failures surface as MCP tool errors, not exceptions', async () => {
    mockQuery.mockRejectedValueOnce(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    const result = await callTool('skynet_list_nodes', {});
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('relation does not exist');
  });

  it('manifest stays in sync with the registry', () => {
    const manifest = listTools();
    expect(manifest).toHaveLength(5);
    expect(manifest.map((t) => t.name)).toContain('skynet_get_network_summary');
  });
});
