import { describe, it, expect } from 'vitest';
import {
  classifyRpcError,
  classifyRpcErrorText,
  emptyErrorClassCounts,
  RPC_ERROR_CLASSES,
} from '@/lib/rpc-error-taxonomy';

describe('emptyErrorClassCounts', () => {
  it('returns a zero counter for every class', () => {
    const counts = emptyErrorClassCounts();
    for (const cls of RPC_ERROR_CLASSES) {
      expect(counts[cls]).toBe(0);
    }
    expect(Object.keys(counts)).toHaveLength(RPC_ERROR_CLASSES.length);
  });
});

describe('classifyRpcError', () => {
  it('classifies timeouts', () => {
    expect(classifyRpcError({ message: 'timeout' })).toBe('timeout');
    expect(classifyRpcError({ message: 'The operation was aborted' })).toBe('timeout');
    expect(classifyRpcError({ message: 'request timed out after 10000ms' })).toBe('timeout');
    expect(classifyRpcError({ message: 'connect ETIMEDOUT 1.2.3.4:443' })).toBe('timeout');
  });

  it('classifies rate limits by status, code and message', () => {
    expect(classifyRpcError({ httpStatus: 429 })).toBe('rate_limit');
    expect(classifyRpcError({ rpcCode: -32005 })).toBe('rate_limit');
    expect(classifyRpcError({ message: 'rate limit exceeded' })).toBe('rate_limit');
    expect(classifyRpcError({ message: 'Too Many Requests' })).toBe('rate_limit');
    expect(classifyRpcError({ message: 'request throttled' })).toBe('rate_limit');
  });

  it('classifies reverts', () => {
    expect(classifyRpcError({ rpcCode: 3 })).toBe('revert');
    expect(classifyRpcError({ message: 'execution reverted' })).toBe('revert');
    expect(classifyRpcError({ message: 'execution reverted: ERC20: insufficient balance' })).toBe(
      'revert'
    );
  });

  it('classifies malformed requests', () => {
    expect(classifyRpcError({ httpStatus: 400 })).toBe('malformed_request');
    expect(classifyRpcError({ rpcCode: -32700 })).toBe('malformed_request');
    expect(classifyRpcError({ rpcCode: -32600 })).toBe('malformed_request');
    expect(classifyRpcError({ rpcCode: -32601 })).toBe('malformed_request');
    expect(classifyRpcError({ rpcCode: -32602 })).toBe('malformed_request');
    expect(classifyRpcError({ message: 'the method eth_foo does not exist/is not available' })).toBe(
      'malformed_request'
    );
    expect(classifyRpcError({ message: 'invalid params: missing field' })).toBe(
      'malformed_request'
    );
  });

  it('classifies node-internal errors', () => {
    expect(classifyRpcError({ httpStatus: 500 })).toBe('node_internal');
    expect(classifyRpcError({ httpStatus: 502 })).toBe('node_internal');
    expect(classifyRpcError({ httpStatus: 503 })).toBe('node_internal');
    expect(classifyRpcError({ rpcCode: -32603 })).toBe('node_internal');
    expect(classifyRpcError({ rpcCode: -32000, message: 'header not found' })).toBe(
      'node_internal'
    );
    expect(classifyRpcError({ message: 'Internal JSON-RPC error' })).toBe('node_internal');
    expect(classifyRpcError({ message: 'invalid_json' })).toBe('node_internal');
    expect(classifyRpcError({ message: 'invalid_block_number' })).toBe('node_internal');
    expect(classifyRpcError({ message: 'missing_result' })).toBe('node_internal');
  });

  it('classifies network errors', () => {
    expect(classifyRpcError({ message: 'connect ECONNREFUSED 1.2.3.4:443' })).toBe('network');
    expect(classifyRpcError({ message: 'read ECONNRESET' })).toBe('network');
    expect(classifyRpcError({ message: 'getaddrinfo ENOTFOUND rpc.example.com' })).toBe('network');
    expect(classifyRpcError({ message: 'fetch failed' })).toBe('network');
    expect(classifyRpcError({ message: 'socket hang up' })).toBe('network');
  });

  it('falls back to unknown for unmatched errors', () => {
    expect(classifyRpcError({})).toBe('unknown');
    expect(classifyRpcError({ httpStatus: 403 })).toBe('unknown');
    expect(classifyRpcError({ message: 'some weird failure' })).toBe('unknown');
  });

  it('gives rate-limit precedence over the -320xx server range', () => {
    expect(classifyRpcError({ rpcCode: -32005, message: 'limit exceeded' })).toBe('rate_limit');
  });

  it('gives timeout precedence over transport details', () => {
    expect(classifyRpcError({ message: 'network timeout' })).toBe('timeout');
  });
});

describe('classifyRpcErrorText', () => {
  it('recovers HTTP status from the persisted "HTTP nnn" prefix', () => {
    expect(classifyRpcErrorText('HTTP 429')).toBe('rate_limit');
    expect(classifyRpcErrorText('HTTP 502')).toBe('node_internal');
    expect(classifyRpcErrorText('HTTP 400')).toBe('malformed_request');
  });

  it('classifies the sentinel strings written by the probe runner', () => {
    expect(classifyRpcErrorText('timeout')).toBe('timeout');
    expect(classifyRpcErrorText('invalid_json')).toBe('node_internal');
    expect(classifyRpcErrorText('invalid_block_number')).toBe('node_internal');
    expect(classifyRpcErrorText('missing_result')).toBe('node_internal');
  });

  it('classifies persisted JSON-RPC error messages', () => {
    expect(classifyRpcErrorText('execution reverted')).toBe('revert');
    expect(classifyRpcErrorText('rate limit exceeded')).toBe('rate_limit');
  });

  it('handles null/empty input', () => {
    expect(classifyRpcErrorText(null)).toBe('unknown');
    expect(classifyRpcErrorText(undefined)).toBe('unknown');
    expect(classifyRpcErrorText('')).toBe('unknown');
  });
});
