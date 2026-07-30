/**
 * #884 — integration tier per-worker env setup.
 *
 * Deliberately the OPPOSITE of lib/test-utils.ts (the unit tier's
 * setupFile): that file `vi.mock()`s 'pg' and '@/lib/db' so no test ever
 * touches a real socket. This file does nothing but populate process.env
 * with the disposable database global-setup.ts already created and migrated
 * to head — `@/lib/db`, `@/lib/env`, `pg`, and every route/service module
 * stay 100% real. That's the entire point of this tier.
 *
 * Must run (and finish) before any test file's own top-level imports, so
 * that the first thing to import `@/lib/env` in this worker sees the
 * disposable database's connection string, not whatever placeholder is in
 * the shell environment. Vitest guarantees setupFiles run first — this is
 * the same mechanism lib/test-utils.ts already relies on for the unit tier.
 */

import { inject } from 'vitest';

const databaseUrl = inject('itestDatabaseUrl');
const apiKey = inject('itestApiKey');

if (!databaseUrl) {
  throw new Error(
    '[integration] itestDatabaseUrl was not provided by global-setup.ts — ' +
      'did global setup fail before provide() ran?'
  );
}

process.env.DATABASE_URL = databaseUrl;
process.env.DB_SCHEMA = 'skynet';
process.env.API_KEYS = apiKey || 'itest_master_key';
// NODE_ENV is typed read-only in @types/node's ProcessEnv; lib/test-utils.ts
// (the unit tier's own setupFile) works around this the same way.
(process.env as any).NODE_ENV = 'test';
