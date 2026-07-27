/**
 * MCP server / LLM-facing API — Issue #636
 *
 * A lightweight, stateless Model Context Protocol (MCP) endpoint that lets
 * LLM agents and other MCP clients query SkyNet telemetry through the
 * standard MCP tool interface instead of hand-rolling REST calls.
 *
 * Transport: single HTTP endpoint (POST /api/v1/mcp) speaking JSON-RPC 2.0
 * exactly as MCP's "Streamable HTTP" transport does for request/response
 * traffic — single requests and batches are both accepted; notifications
 * (requests without an `id`) are acknowledged with HTTP 202 and no body.
 * There are no server-sent-event streams and no sessions: every request is
 * independent, which keeps the endpoint compatible with a plain Next.js
 * route handler.
 *
 * Supported methods:
 *   initialize            → protocol version, serverInfo, capabilities
 *   ping                  → {}
 *   tools/list            → read-only tool manifest with JSON Schemas
 *   tools/call            → execute a tool (arguments validated per schema)
 *   resources/list        → { resources: [] }   (no resources exposed yet)
 *   prompts/list          → { prompts: [] }     (no prompts exposed yet)
 *   notifications/*       → accepted, no response
 *
 * Security model:
 *   - POST requires a Bearer API key (same authenticateRequest() as the
 *     rest of the v1 API); the GET discovery manifest is public like the
 *     other dashboard read endpoints.
 *   - Every tool is READ-ONLY: SQL is hard-coded in this module with all
 *     caller input bound as parameters. Filter values are validated
 *     (enums / length-capped strings / clamped integers) before use, so a
 *     hostile or confused LLM cannot inject SQL or run away with unbounded
 *     result sets (every query is LIMIT-capped at 200 rows).
 *   - Tool execution failures (DB down, missing migration) are reported as
 *     MCP tool errors (isError: true) — never as protocol errors and never
 *     as thrown exceptions, so one bad call cannot break a batch.
 */

import { query } from '@/lib/db';

// ─────────────────────────────────────────────────────────────
// Protocol constants
// ─────────────────────────────────────────────────────────────

/** MCP protocol revision this server implements. */
export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_NAME = 'skynet-mcp';
export const MCP_SERVER_VERSION = '1.0.0';

/** JSON-RPC 2.0 error codes. */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;

export type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  /** JSON Schema (draft-07 subset) describing the tool arguments. */
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MAX_HOURS = 24 * 30; // 30 days
const DEFAULT_ALERT_STATS_HOURS = 24;

const NODE_ROLES = ['masternode', 'fullnode', 'archive', 'rpc'] as const;
const ALERT_SEVERITIES = ['critical', 'warning', 'info'] as const;
const ALERT_STATUSES = ['active', 'acknowledged', 'resolved'] as const;

// ─────────────────────────────────────────────────────────────
// Argument validation helpers (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

/** Clamp an integer argument into [1, max]; falls back when absent/invalid type. */
export function clampLimit(value: unknown, fallback: number = DEFAULT_LIMIT, max: number = MAX_LIMIT): number {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/** Validate an optional enum argument; returns the value or an error message. */
function enumArg(
  value: unknown,
  allowed: readonly string[],
  label: string,
): { value?: string } | { error: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'string' || !allowed.includes(value)) {
    return { error: `Invalid ${label} (expected one of: ${allowed.join(', ')})` };
  }
  return { value };
}

/** Validate an optional short free-text filter (parameterized downstream). */
function textArg(value: unknown, label: string, maxLen = 100): { value?: string } | { error: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) {
    return { error: `Invalid ${label} (expected a string of 1-${maxLen} characters)` };
  }
  return { value };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─────────────────────────────────────────────────────────────
// Tool implementations (read-only SQL, parameterized)
// ─────────────────────────────────────────────────────────────

function textResult(payload: unknown): McpToolCallResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function toolError(message: string): McpToolCallResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function toolNetworkSummary(args: Record<string, unknown>): Promise<McpToolCallResult> {
  const network = textArg(args.network, 'network', 50);
  if ('error' in network) throw new InvalidParamsError(network.error);

  const params: unknown[] = [];
  const networkFilter = network.value !== undefined ? 'AND network = $1' : '';
  if (network.value !== undefined) params.push(network.value);

  const [totals, byStatus, byRole, byClient, activeAlerts] = await Promise.all([
    query(
      `SELECT COUNT(*)::int AS total_nodes,
              COUNT(*) FILTER (WHERE is_active)::int AS active_nodes,
              COUNT(*) FILTER (WHERE is_syncing)::int AS syncing_nodes,
              COUNT(*) FILTER (WHERE stalled)::int AS stalled_nodes,
              MAX(block_height) AS max_block_height,
              ROUND(AVG(health_score)) AS avg_health_score,
              SUM(peer_count)::int AS total_peers
         FROM skynet.nodes
        WHERE is_active ${networkFilter}`,
      params,
    ),
    query(
      `SELECT COALESCE(status, 'unknown') AS status, COUNT(*)::int AS count
         FROM skynet.nodes WHERE is_active ${networkFilter} GROUP BY 1 ORDER BY 2 DESC`,
      params,
    ),
    query(
      `SELECT role, COUNT(*)::int AS count
         FROM skynet.nodes WHERE is_active ${networkFilter} GROUP BY 1 ORDER BY 2 DESC`,
      params,
    ),
    query(
      `SELECT COALESCE(client_type, 'unknown') AS client_type, COUNT(*)::int AS count
         FROM skynet.nodes WHERE is_active ${networkFilter} GROUP BY 1 ORDER BY 2 DESC`,
      params,
    ),
    query(
      `SELECT severity, COUNT(*)::int AS count
         FROM skynet.alerts WHERE status = 'active' GROUP BY 1`,
      [],
    ),
  ]);

  return textResult({
    network: network.value ?? 'all',
    totals: totals.rows[0] ?? {},
    nodesByStatus: byStatus.rows,
    nodesByRole: byRole.rows,
    nodesByClient: byClient.rows,
    activeAlertsBySeverity: activeAlerts.rows,
  });
}

async function toolListNodes(args: Record<string, unknown>): Promise<McpToolCallResult> {
  const role = enumArg(args.role, NODE_ROLES, 'role');
  if ('error' in role) throw new InvalidParamsError(role.error);
  const status = textArg(args.status, 'status', 20);
  if ('error' in status) throw new InvalidParamsError(status.error);
  const network = textArg(args.network, 'network', 50);
  if ('error' in network) throw new InvalidParamsError(network.error);
  const limit = clampLimit(args.limit);

  const result = await query(
    `SELECT id, name, host, role, status, network, chain_id,
            client_type, client_version, block_height, peer_count,
            is_syncing, sync_percent, health_score, stalled, last_seen
       FROM skynet.nodes
      WHERE ($1::text IS NULL OR role = $1)
        AND ($2::text IS NULL OR status = $2)
        AND ($3::text IS NULL OR network = $3)
      ORDER BY last_seen DESC NULLS LAST
      LIMIT $4`,
    [role.value ?? null, status.value ?? null, network.value ?? null, limit],
  );

  return textResult({ count: result.rows.length, nodes: result.rows });
}

async function toolGetNode(args: Record<string, unknown>): Promise<McpToolCallResult> {
  const hasId = args.id !== undefined && args.id !== null;
  const hasName = args.name !== undefined && args.name !== null;
  if (hasId === hasName) {
    throw new InvalidParamsError('Provide exactly one of: id, name');
  }

  let where: string;
  let param: string;
  if (hasId) {
    if (typeof args.id !== 'string' || !UUID_RE.test(args.id)) {
      throw new InvalidParamsError('Invalid id (expected a UUID)');
    }
    where = 'id = $1';
    param = args.id;
  } else {
    const name = textArg(args.name, 'name');
    if ('error' in name) throw new InvalidParamsError(name.error);
    where = 'name = $1';
    param = name.value as string;
  }

  const result = await query(
    `SELECT id, name, host, role, status, network, chain_id,
            client_type, client_version, block_height, block_hash, peer_count,
            is_syncing, sync_percent, health_score, stalled,
            enode, coinbase, location_city, location_country,
            last_heartbeat, last_seen, created_at
       FROM skynet.nodes
      WHERE ${where}
      LIMIT 1`,
    [param],
  );

  if (result.rows.length === 0) {
    return toolError(`No SkyNet node found for ${hasId ? `id "${param}"` : `name "${param}"`}`);
  }
  return textResult({ node: result.rows[0] });
}

async function toolListAlerts(args: Record<string, unknown>): Promise<McpToolCallResult> {
  const severity = enumArg(args.severity, ALERT_SEVERITIES, 'severity');
  if ('error' in severity) throw new InvalidParamsError(severity.error);
  const status = enumArg(args.status, ALERT_STATUSES, 'status');
  if ('error' in status) throw new InvalidParamsError(status.error);
  let nodeId: string | undefined;
  if (args.nodeId !== undefined && args.nodeId !== null) {
    if (typeof args.nodeId !== 'string' || !UUID_RE.test(args.nodeId)) {
      throw new InvalidParamsError('Invalid nodeId (expected a UUID)');
    }
    nodeId = args.nodeId;
  }
  const limit = clampLimit(args.limit);

  const result = await query(
    `SELECT id, node_id, node_name, severity, title, message, status,
            rule_type, triggered_at, acknowledged_at, resolved_at
       FROM skynet.alerts
      WHERE ($1::text IS NULL OR severity = $1)
        AND ($2::text IS NULL OR status = $2)
        AND ($3::text IS NULL OR node_id::text = $3)
      ORDER BY triggered_at DESC
      LIMIT $4`,
    [severity.value ?? null, status.value ?? 'active', nodeId ?? null, limit],
  );

  return textResult({ count: result.rows.length, alerts: result.rows });
}

async function toolAlertStats(args: Record<string, unknown>): Promise<McpToolCallResult> {
  const hours = clampLimit(args.hours, DEFAULT_ALERT_STATS_HOURS, MAX_HOURS);

  const result = await query(
    `SELECT severity, status, COUNT(*)::int AS count
       FROM skynet.alerts
      WHERE triggered_at >= NOW() - make_interval(hours => $1::int)
      GROUP BY 1, 2
      ORDER BY 1, 2`,
    [hours],
  );

  return textResult({ windowHours: hours, stats: result.rows });
}

// ─────────────────────────────────────────────────────────────
// Tool registry
// ─────────────────────────────────────────────────────────────

type ToolHandler = (args: Record<string, unknown>) => Promise<McpToolCallResult>;

const TOOLS: Array<McpToolDefinition & { handler: ToolHandler }> = [
  {
    name: 'skynet_get_network_summary',
    description:
      'Fleet-wide XDC network overview from SkyNet: node totals, nodes grouped by ' +
      'status/role/client, max observed block height, average health score, total peer ' +
      'count and active alert counts by severity. Use this first to orient yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        network: { type: 'string', description: 'Restrict to one network (e.g. "mainnet", "apothem").' },
      },
      additionalProperties: false,
    },
    handler: toolNetworkSummary,
  },
  {
    name: 'skynet_list_nodes',
    description:
      'List monitored XDC nodes with role, status, client, block height, sync state and ' +
      'health score. Filter by role (masternode/fullnode/archive/rpc), status and network.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: [...NODE_ROLES] },
        status: { type: 'string', description: 'Node status filter (e.g. "online", "offline", "syncing").' },
        network: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
      },
      additionalProperties: false,
    },
    handler: toolListNodes,
  },
  {
    name: 'skynet_get_node',
    description:
      'Get full detail for one monitored node by UUID or exact name: identity, client ' +
      'version, block height/hash, sync progress, peers, health, enode and coinbase.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Node UUID.' },
        name: { type: 'string', description: 'Exact node name.' },
      },
      additionalProperties: false,
    },
    handler: toolGetNode,
  },
  {
    name: 'skynet_list_alerts',
    description:
      'List SkyNet alerts (default: currently active) with severity, affected node, ' +
      'title, message and timestamps. Filter by severity, status or node.',
    inputSchema: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: [...ALERT_SEVERITIES] },
        status: { type: 'string', enum: [...ALERT_STATUSES], default: 'active' },
        nodeId: { type: 'string', description: 'Restrict to alerts for one node UUID.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
      },
      additionalProperties: false,
    },
    handler: toolListAlerts,
  },
  {
    name: 'skynet_get_alert_stats',
    description:
      'Alert counts grouped by severity and status over a trailing time window ' +
      '(default 24 hours, max 720). Useful for "how noisy has the network been" questions.',
    inputSchema: {
      type: 'object',
      properties: {
        hours: { type: 'integer', minimum: 1, maximum: MAX_HOURS, default: DEFAULT_ALERT_STATS_HOURS },
      },
      additionalProperties: false,
    },
    handler: toolAlertStats,
  },
];

/** Public manifest — what tools/list returns and what the GET discovery doc exposes. */
export function listTools(): McpToolDefinition[] {
  return TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

class InvalidParamsError extends Error {}

/** Execute a registered tool. Throws InvalidParamsError for bad arguments. */
export async function callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    throw new InvalidParamsError(`Unknown tool "${name}"`);
  }
  try {
    return await tool.handler(args);
  } catch (err: any) {
    if (err instanceof InvalidParamsError) throw err;
    // DB down, missing migration, etc. — a tool-level error, not a protocol error.
    return toolError(`Tool "${name}" failed: ${err?.message ?? 'unknown error'}`);
  }
}

// ─────────────────────────────────────────────────────────────
// JSON-RPC 2.0 / MCP dispatch
// ─────────────────────────────────────────────────────────────

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

export function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Handle one JSON-RPC payload member. Returns the response, or null when the
 * payload is a notification (no `id`) and must not be answered.
 */
export async function handleMcpMessage(raw: unknown): Promise<JsonRpcResponse | null> {
  if (!isPlainObject(raw) || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string') {
    // Invalid Request — notifications cannot be identified, but a malformed
    // envelope still gets an error response with a null id per JSON-RPC.
    return rpcError(null, RPC_INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request');
  }

  const hasId = Object.prototype.hasOwnProperty.call(raw, 'id');
  const id = (hasId ? (raw.id as JsonRpcId) : null) ?? null;
  const method = raw.method;
  const params = raw.params;

  // Notifications (no id) never produce a response.
  if (!hasId) {
    return null;
  }

  switch (method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        instructions:
          'SkyNet read-only telemetry for the XDC Network. Call tools/list to ' +
          'discover the available read-only tools (fleet summary, node lookup, alerts).',
      });

    case 'ping':
      return rpcResult(id, {});

    case 'tools/list':
      return rpcResult(id, { tools: listTools() });

    case 'tools/call': {
      if (!isPlainObject(params) || typeof params.name !== 'string') {
        return rpcError(id, RPC_INVALID_PARAMS, 'tools/call requires params.name (string)');
      }
      const toolArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(toolArgs)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'tools/call params.arguments must be an object');
      }
      try {
        const result = await callTool(params.name, toolArgs);
        return rpcResult(id, result);
      } catch (err: any) {
        if (err instanceof InvalidParamsError) {
          return rpcError(id, RPC_INVALID_PARAMS, err.message);
        }
        return rpcError(id, RPC_INVALID_PARAMS, `Tool "${params.name}" failed`, err?.message);
      }
    }

    case 'resources/list':
      return rpcResult(id, { resources: [] });

    case 'prompts/list':
      return rpcResult(id, { prompts: [] });

    default:
      return rpcError(id, RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

/**
 * Handle a full request body: a single JSON-RPC message or a non-empty batch.
 * Returns the response object, an array of responses, or null when every
 * member was a notification (caller answers with HTTP 202).
 */
export async function handleMcpPayload(
  payload: unknown,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return rpcError(null, RPC_INVALID_REQUEST, 'Empty JSON-RPC batch');
    }
    const responses = await Promise.all(payload.map(handleMcpMessage));
    const filtered = responses.filter((r): r is JsonRpcResponse => r !== null);
    return filtered.length > 0 ? filtered : null;
  }
  return handleMcpMessage(payload);
}
