/**
 * Tests for the #636 MCP endpoint:
 *   GET  /api/v1/mcp — public discovery manifest (server info + tool schemas)
 *   POST /api/v1/mcp — authenticated JSON-RPC 2.0 MCP endpoint (single,
 *                      batch, notifications, parse errors)
 * The DB layer is mocked; tool SQL is covered by
 * __tests__/lib/mcp-server.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/v1/mcp/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/mcp (#636)', () => {
  it('returns the discovery manifest without auth', async () => {
    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.protocol).toBe('mcp');
    expect(body.data.protocolVersion).toBe('2024-11-05');
    expect(body.data.endpoint).toBe('/api/v1/mcp');
    expect(Array.isArray(body.data.tools)).toBe(true);
    expect(body.data.tools.length).toBe(5);
    expect(body.data.tools[0]).toHaveProperty('inputSchema');
  });
});

describe('POST /api/v1/mcp (#636)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('rejects unauthenticated requests', async () => {
    const res = await POST(
      createMockRequest('POST', '/api/v1/mcp', {
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
      }),
    );
    expect(res.status).toBe(401);
  });

  it('handles initialize and ping', async () => {
    for (const method of ['initialize', 'ping']) {
      const res = await POST(
        createAuthenticatedRequest('POST', '/api/v1/mcp', {
          body: { jsonrpc: '2.0', id: 1, method },
        }),
      );
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.jsonrpc).toBe('2.0');
      expect(body.id).toBe(1);
      expect(body.error).toBeUndefined();
    }
  });

  it('executes a tool call end-to-end', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'n1', name: 'xdc-mn-1' }] });

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/mcp', {
        body: {
          jsonrpc: '2.0',
          id: 'call-1',
          method: 'tools/call',
          params: { name: 'skynet_list_nodes', arguments: { role: 'masternode' } },
        },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.id).toBe('call-1');
    expect(body.result.isError).toBeUndefined();
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.count).toBe(1);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('handles batches with mixed results', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/mcp', {
        body: [
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { jsonrpc: '2.0', id: 2, method: 'unknown/method' },
        ] as unknown as Record<string, unknown>,
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toHaveLength(2);
    expect(body[0].result).toEqual({});
    expect(body[1].error.code).toBe(-32601);
  });

  it('acknowledges notification-only payloads with 202 and no body', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/mcp', {
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      }),
    );
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  it('returns a JSON-RPC parse error with HTTP 400 for invalid JSON', async () => {
    const req = new NextRequest(new URL('http://localhost/api/v1/mcp'), {
      method: 'POST',
      headers: new Headers({
        Authorization: 'Bearer test_master_key_12345',
        'content-type': 'application/json',
      }),
      body: '{not json',
    });
    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error.code).toBe(-32700);
    expect(body.id).toBeNull();
  });

  it('returns -32602 for invalid tool arguments', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/mcp', {
        body: {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'skynet_list_alerts', arguments: { status: 'exploded' } },
        },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain('status');
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
