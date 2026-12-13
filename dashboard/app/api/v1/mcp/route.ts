/**
 * MCP server / LLM-facing API — Issue #636
 *
 * POST /api/v1/mcp — stateless MCP (Model Context Protocol) endpoint speaking
 * JSON-RPC 2.0 over HTTP (lib/mcp-server.ts). LLM agents / MCP clients call
 * `initialize`, `tools/list` and `tools/call` to query SkyNet telemetry
 * through a read-only tool set (fleet summary, node list/detail, alerts).
 * Single requests and batches are accepted; notification-only payloads are
 * acknowledged with HTTP 202. Authenticated with the same Bearer API keys as
 * the rest of the v1 API.
 *
 * GET /api/v1/mcp — public discovery manifest for LLM clients that do not
 * speak MCP yet: server identity, protocol version, transport, auth scheme
 * and the full tool manifest with JSON Schemas. Unauthenticated, matching
 * the dashboard-read precedent of the other v1 GET endpoints.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  handleMcpPayload,
  listTools,
  rpcError,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  RPC_PARSE_ERROR,
} from '@/lib/mcp-server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  return NextResponse.json({
    success: true,
    data: {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
      protocol: 'mcp',
      protocolVersion: MCP_PROTOCOL_VERSION,
      endpoint: '/api/v1/mcp',
      transport: 'http+json-rpc',
      authentication: 'Bearer API key (Authorization header) — required for POST',
      capabilities: { tools: { listChanged: false } },
      tools: listTools(),
    },
  });
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return NextResponse.json(
        rpcError(null, RPC_PARSE_ERROR, 'Parse error: request body is not valid JSON'),
        { status: 400 },
      );
    }

    const response = await handleMcpPayload(payload);
    if (response === null) {
      // Notifications only — acknowledged, nothing to return.
      return new NextResponse(null, { status: 202 });
    }
    return NextResponse.json(response);
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
