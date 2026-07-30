/**
 * #884 — minimal NextRequest builder for the integration tier.
 *
 * Deliberately NOT imported from lib/test-utils.ts: that module's whole
 * purpose is `vi.mock('pg', ...)` / `vi.mock('@/lib/db', ...)` side effects
 * for the unit tier, and importing it here (even just for
 * `createMockRequest`) would risk pulling those mocks into this tier's
 * module graph and silencing the real Postgres calls this tier exists to
 * exercise. This is a deliberately small, independent duplicate.
 */

import { NextRequest } from 'next/server';
import { inject } from 'vitest';

export function apiKey(): string {
  return inject('itestApiKey') || 'itest_master_key';
}

export function jsonRequest(
  method: string,
  url: string,
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    authenticated?: boolean;
  } = {}
): NextRequest {
  const { body, headers = {}, authenticated = true } = options;

  const finalHeaders: Record<string, string> = { ...headers };
  if (authenticated && !finalHeaders['authorization'] && !finalHeaders['Authorization']) {
    finalHeaders['Authorization'] = `Bearer ${apiKey()}`;
  }
  if (body !== undefined && !finalHeaders['content-type']) {
    finalHeaders['content-type'] = 'application/json';
  }

  return new NextRequest(new URL(url, 'http://localhost'), {
    method,
    headers: new Headers(finalHeaders),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
