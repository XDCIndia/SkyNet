/**
 * Unit tests for lib/api-client.ts (#160).
 * Verifies error classification (network / auth / timeout / server) and the
 * fetchJson contract: throws ApiRequestError with a user-friendly,
 * retry-aware state instead of silently failing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ApiRequestError,
  DEFAULT_TIMEOUT_MS,
  errorStateFromException,
  errorStateFromHttpStatus,
  fetchJson,
} from '@/lib/api-client';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('errorStateFromHttpStatus', () => {
  it('classifies 401/403 as non-retryable auth errors', () => {
    for (const status of [401, 403]) {
      const state = errorStateFromHttpStatus(status);
      expect(state.code).toBe('AUTH_ERROR');
      expect(state.retryable).toBe(false);
      expect(state.message).toMatch(/sign in/i);
    }
  });

  it('classifies 5xx as retryable server errors', () => {
    for (const status of [500, 502, 503]) {
      const state = errorStateFromHttpStatus(status);
      expect(state.code).toBe('SERVER_ERROR');
      expect(state.retryable).toBe(true);
      expect(state.message).toContain(String(status));
    }
  });

  it('classifies 429 as retryable rate limiting', () => {
    const state = errorStateFromHttpStatus(429);
    expect(state.code).toBe('RATE_LIMITED');
    expect(state.retryable).toBe(true);
  });

  it('classifies other 4xx as non-retryable HTTP errors', () => {
    const state = errorStateFromHttpStatus(404);
    expect(state.code).toBe('HTTP_ERROR');
    expect(state.retryable).toBe(false);
    expect(state.message).toContain('404');
  });
});

describe('errorStateFromException', () => {
  it('classifies TypeError as a retryable network failure', () => {
    const state = errorStateFromException(new TypeError('fetch failed'));
    expect(state.code).toBe('NETWORK_ERROR');
    expect(state.retryable).toBe(true);
    expect(state.message).toMatch(/reach the server/i);
  });

  it('classifies AbortError/TimeoutError as a retryable timeout', () => {
    for (const name of ['AbortError', 'TimeoutError']) {
      const err = new Error('aborted');
      err.name = name;
      const state = errorStateFromException(err);
      expect(state.code).toBe('TIMEOUT');
      expect(state.retryable).toBe(true);
    }
  });

  it('passes through ApiRequestError state unchanged', () => {
    const original = new ApiRequestError({ message: 'boom', code: 'SERVER_ERROR', retryable: true });
    expect(errorStateFromException(original)).toBe(original.state);
  });

  it('falls back to a generic retryable state for unknown values', () => {
    const state = errorStateFromException('weird');
    expect(state.code).toBe('UNKNOWN_ERROR');
    expect(state.retryable).toBe(true);
    expect(state.message).toBeTruthy();
  });
});

describe('fetchJson', () => {
  it('resolves with parsed JSON on success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    ));
    await expect(fetchJson<{ ok: boolean }>('/api/x')).resolves.toEqual({ ok: true });
  });

  it('applies a default timeout signal', async () => {
    const spy = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    await fetchJson('/api/x');
    const signal = spy.mock.calls[0][1]?.signal as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('throws ApiRequestError with classified state on HTTP failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 503 })));
    const err = (await fetchJson('/api/x').catch((e) => e)) as ApiRequestError;
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.state.code).toBe('SERVER_ERROR');
    expect(err.state.retryable).toBe(true);
  });

  it('throws ApiRequestError on network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const err = (await fetchJson('/api/x').catch((e) => e)) as ApiRequestError;
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.state.code).toBe('NETWORK_ERROR');
  });

  it('throws ApiRequestError on timeout abort', async () => {
    const timeout = new Error('The operation timed out');
    timeout.name = 'TimeoutError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));
    const err = (await fetchJson('/api/x').catch((e) => e)) as ApiRequestError;
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.state.code).toBe('TIMEOUT');
  });
});
