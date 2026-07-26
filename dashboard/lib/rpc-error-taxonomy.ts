/**
 * RPC Error Taxonomy — Issue #702
 *
 * Classifies upstream RPC failures into a small, stable set of buckets so
 * per-method analytics (lib/rpc-analytics.ts) can report *why* endpoints
 * fail, not just how often:
 *
 *   timeout            — aborted/deadline-exceeded requests
 *   rate_limit         — HTTP 429 / RPC -32005 / throttling messages
 *   revert             — EVM execution reverts (eth_call, sends)
 *   malformed_request  — JSON-RPC -3260x/-32700, HTTP 400, unknown method
 *   node_internal      — node-side failures: HTTP 5xx, -32603, -320xx server
 *                        errors, malformed success payloads from the node
 *   network            — transport failures (DNS, refused/reset connections)
 *   unknown            — anything that does not match the buckets above
 *
 * Classification works on structured input (HTTP status / JSON-RPC error
 * code / message) at capture time, and on the sanitized error text persisted
 * in skynet.rpc_probe_results.error at aggregation time, so historical rows
 * remain classifiable without a schema change.
 */

export const RPC_ERROR_CLASSES = [
  'timeout',
  'rate_limit',
  'revert',
  'malformed_request',
  'node_internal',
  'network',
  'unknown',
] as const;

export type RpcErrorClass = (typeof RPC_ERROR_CLASSES)[number];

/** Zero-filled counter map for every taxonomy class. */
export function emptyErrorClassCounts(): Record<RpcErrorClass, number> {
  return {
    timeout: 0,
    rate_limit: 0,
    revert: 0,
    malformed_request: 0,
    node_internal: 0,
    network: 0,
    unknown: 0,
  };
}

export interface RpcErrorInput {
  /** HTTP status code, when the request reached the server. */
  httpStatus?: number | null;
  /** JSON-RPC error.code, when the server returned an error object. */
  rpcCode?: number | null;
  /** Free-form error message / sanitized error text. */
  message?: string | null;
}

/**
 * Classify an RPC failure. Precedence matters: a 429 is also "just" an HTTP
 * error, and -32005 sits inside the -320xx server range, so the more
 * specific buckets are checked first.
 */
export function classifyRpcError(input: RpcErrorInput): RpcErrorClass {
  const httpStatus = input.httpStatus ?? null;
  const rpcCode = input.rpcCode ?? null;
  const msg = (input.message ?? '').toLowerCase();

  // timeout
  if (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('etimedout') ||
    msg.includes('aborted')
  ) {
    return 'timeout';
  }

  // rate limit
  if (
    httpStatus === 429 ||
    rpcCode === -32005 ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('throttl')
  ) {
    return 'rate_limit';
  }

  // revert (EVM execution failures)
  if (rpcCode === 3 || msg.includes('revert')) {
    return 'revert';
  }

  // malformed request (JSON-RPC spec errors / client-side mistakes)
  if (
    httpStatus === 400 ||
    rpcCode === -32700 || // parse error
    rpcCode === -32600 || // invalid request
    rpcCode === -32601 || // method not found
    rpcCode === -32602 || // invalid params
    msg.includes('method not found') ||
    msg.includes('does not exist') ||
    msg.includes('invalid params') ||
    msg.includes('invalid request') ||
    msg.includes('parse error')
  ) {
    return 'malformed_request';
  }

  // node-internal (server-side failures and malformed success payloads)
  if (
    (httpStatus !== null && httpStatus >= 500) ||
    rpcCode === -32603 ||
    (rpcCode !== null && rpcCode <= -32000 && rpcCode >= -32099) ||
    msg.includes('internal error') ||
    msg.includes('internal json-rpc') ||
    msg.includes('invalid_json') ||
    msg.includes('invalid_block_number') ||
    msg.includes('missing_result') ||
    msg.includes('bad gateway') ||
    msg.includes('service unavailable')
  ) {
    return 'node_internal';
  }

  // network (transport-level failures)
  if (
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('enotfound') ||
    msg.includes('epipe') ||
    msg.includes('fetch failed') ||
    msg.includes('socket hang up') ||
    msg.includes('network') ||
    msg.includes('dns')
  ) {
    return 'network';
  }

  return 'unknown';
}

/**
 * Classify the sanitized error text persisted by the probe runner
 * (e.g. "HTTP 429", "timeout", "execution reverted"). Historical rows only
 * carry this string, so the HTTP status is recovered from the "HTTP nnn"
 * prefix when present.
 */
export function classifyRpcErrorText(error: string | null | undefined): RpcErrorClass {
  if (!error) return 'unknown';
  const match = /^HTTP (\d{3})/i.exec(error.trim());
  const httpStatus = match ? Number(match[1]) : null;
  return classifyRpcError({ httpStatus, message: error });
}
