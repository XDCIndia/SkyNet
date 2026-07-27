# MCP Server / LLM-Facing API — Issue #636

A stateless [Model Context Protocol](https://modelcontextprotocol.io) (MCP)
endpoint that lets LLM agents and MCP clients query SkyNet telemetry through
the standard MCP tool interface instead of hand-rolling REST calls.

## Endpoint

```
POST /api/v1/mcp        (API key required — Bearer token, same as the v1 API)
GET  /api/v1/mcp        (public discovery manifest, no auth)
```

The transport is JSON-RPC 2.0 over a single HTTP endpoint — the
request/response subset of MCP's "Streamable HTTP" transport. Single
requests and batches are both accepted. Notifications (messages without an
`id`) are acknowledged with HTTP 202 and no body. There are no sessions and
no SSE streams: every request is independent, which keeps the endpoint a
plain Next.js route handler.

## Protocol

Supported methods (`lib/mcp-server.ts`, protocol version `2024-11-05`):

- `initialize` — returns `protocolVersion`, `serverInfo`, `capabilities`
  and usage `instructions`.
- `ping` — `{}`.
- `tools/list` — the read-only tool manifest with JSON Schemas.
- `tools/call` — executes a tool; `params.name` plus optional
  `params.arguments` object.
- `resources/list`, `prompts/list` — empty collections (nothing exposed yet).
- `notifications/*` — accepted, never answered.

Standard JSON-RPC error codes apply: `-32700` parse error (HTTP 400),
`-32600` invalid request, `-32601` method not found, `-32602` invalid
params (unknown tool, failed argument validation).

## Tools

All tools are **read-only** and run against the existing SkyNet schema —
no migrations required. Every query is `LIMIT`-capped (max 200 rows) and
all caller input is validated and bound as parameters.

| Tool | Purpose |
|------|---------|
| `skynet_get_network_summary` | Fleet totals, nodes by status/role/client, max block height, avg health, active alerts by severity. Optional `network` filter. |
| `skynet_list_nodes` | Monitored nodes with role/status/client/block height/sync/health. Filters: `role`, `status`, `network`, `limit`. |
| `skynet_get_node` | Full detail for one node by `id` (UUID) or exact `name` (exactly one required). |
| `skynet_list_alerts` | Alerts (default: active) with severity/node/title/timestamps. Filters: `severity`, `status`, `nodeId`, `limit`. |
| `skynet_get_alert_stats` | Alert counts by severity and status over a trailing window (`hours`, default 24, max 720). |

Tool results follow the MCP content format
(`{ content: [{ type: "text", text: "<json>" }] }`). Failures (DB down,
missing table) come back as tool errors with `isError: true` — never as
protocol errors — so one failing call cannot break a batch.

## Example

```bash
curl -s -X POST http://localhost:3005/api/v1/mcp \
  -H "Authorization: Bearer $API_KEY" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"skynet_get_network_summary","arguments":{"network":"mainnet"}}}'
```

For clients that do not speak MCP, `GET /api/v1/mcp` returns a discovery
document (server identity, protocol version, transport, auth scheme and the
full tool manifest with JSON Schemas) that an LLM can use to construct
calls directly.

## Security

- POST requires a Bearer API key (`API_KEYS` master keys or per-node DB
  keys), identical to the rest of the v1 API.
- SQL is hard-coded in `lib/mcp-server.ts`; filter values are validated
  (enums, UUID format, length caps, clamped integers) before being bound
  as query parameters. A hostile or confused LLM cannot inject SQL or pull
  unbounded result sets.
