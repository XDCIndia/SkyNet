/**
 * Regression tests for withTransaction()'s retry policy
 * (lib/db/resilient-client.ts).
 *
 * Post-merge, per-statement retry via queryWithResilience (maxRetries: 3 on
 * ECONNRESET/57P01/etc — see RETRYABLE_ERROR_CODES) was dropped for the two
 * heartbeat routes and bulk-delete in favor of transactional atomicity
 * (#806/#807), but withTransaction() only retried on '40001' (serialization
 * failure / deadlock) — a transient connection reset mid-transaction was a
 * guaranteed 500 with no retry at all, unlike before.
 *
 * The fix widens the retry condition to isRetryableError() (the same set
 * queryWithResilience already uses), which is safe here because retrying
 * only replays BEGIN..COMMIT: nothing in the callback can have durably
 * committed if the connection was lost before COMMIT was reached.
 *
 * This imports the real @/lib/db/resilient-client module directly (NOT the
 * @/lib/db barrel, which lib/test-utils.ts mocks wholesale) so the actual
 * retry loop runs. `pg`'s Pool is still mocked globally (test-utils.ts), so
 * no real Postgres connection is made.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { withTransaction } from '@/lib/db/resilient-client';
import { mockPgClient } from '@/lib/test-utils';

describe('withTransaction retry policy', () => {
  beforeEach(() => {
    mockPgClient.query.mockReset();
    // BEGIN / COMMIT / ROLLBACK all succeed by default; the callback under
    // test throws or succeeds independently of these.
    mockPgClient.query.mockResolvedValue({ rows: [] });
  });

  it('retries the whole transaction and succeeds after a transient ECONNRESET', async () => {
    let attempt = 0;
    const fn = async (_client: unknown) => {
      attempt++;
      if (attempt === 1) {
        const err: any = new Error('read ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      }
      return 'ok';
    };

    const result = await withTransaction(fn);

    expect(result).toBe('ok');
    expect(attempt).toBe(2); // failed once, retried, succeeded
  });

  it('still retries on 40001 (serialization failure / deadlock) as before', async () => {
    let attempt = 0;
    const fn = async (_client: unknown) => {
      attempt++;
      if (attempt === 1) {
        const err: any = new Error('deadlock detected');
        err.code = '40001';
        throw err;
      }
      return 'ok';
    };

    const result = await withTransaction(fn);

    expect(result).toBe('ok');
    expect(attempt).toBe(2);
  });

  it('does not retry a non-retryable error and throws immediately', async () => {
    let attempt = 0;
    const fn = async (_client: unknown) => {
      attempt++;
      const err: any = new Error('syntax error at or near "SELCT"');
      err.code = '42601'; // undefined_column / syntax error class — not retryable
      throw err;
    };

    await expect(withTransaction(fn)).rejects.toThrow('syntax error');
    expect(attempt).toBe(1);
  });

  it('gives up and throws after exhausting retries on a persistently retryable error', async () => {
    let attempt = 0;
    const fn = async (_client: unknown) => {
      attempt++;
      const err: any = new Error('connection reset by peer');
      err.code = 'ECONNRESET';
      throw err;
    };

    await expect(withTransaction(fn, { maxRetries: 2 })).rejects.toThrow('connection reset by peer');
    expect(attempt).toBe(2);
  });
});
