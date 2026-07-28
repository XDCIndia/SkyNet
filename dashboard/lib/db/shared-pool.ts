/**
 * XDC SkyNet - Shared Database Pool
 *
 * Single pg.Pool for all API route modules and background engines that used
 * to allocate their own module-level `new Pool()`. Those per-module pools
 * (25+ modules x pg default max=10) exhausted Postgres max_connections
 * ("sorry, too many clients already"), tripping the circuit breaker and
 * 500ing most of /api/v1.
 *
 * The pool is cached on globalThis so Next.js dev-mode Fast Refresh (which
 * re-evaluates modules) reuses the same pool instead of leaking a new one
 * on every reload.
 */

import { Pool } from 'pg';

const globalForPool = globalThis as unknown as { __skynetSharedPool?: Pool };

export function getSharedPool(): Pool {
  if (!globalForPool.__skynetSharedPool) {
    const pool = new Pool({
      connectionString:
        process.env.DATABASE_URL ||
        'postgresql://gateway:gateway@localhost:5433/xdc_gateway',
      max: parseInt(process.env.DB_POOL_MAX || '10', 10),
      idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT || '30000', 10),
      connectionTimeoutMillis: parseInt(process.env.DB_CONNECTION_TIMEOUT || '5000', 10),
    });

    pool.on('error', (err: Error) => {
      console.error('Unexpected error on idle PostgreSQL client (shared pool)', err);
    });

    globalForPool.__skynetSharedPool = pool;
  }
  return globalForPool.__skynetSharedPool;
}
