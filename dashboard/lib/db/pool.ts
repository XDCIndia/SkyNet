/**
 * XDC SkyNet - Shared database pool singleton
 *
 * Both lib/db/client.ts and lib/db/resilient-client.ts import this module so
 * the dashboard process owns exactly one pg.Pool. Previously each module lazily
 * created its own pool, which could sum to 40 connections per process. With
 * Postgres max_connections at 100 and several long-running sidecars, the
 * per-process limit is kept conservative (default max 10) to avoid exhausting
 * the DB.
 */

import { Pool } from 'pg';
import { env } from '../env';

const DATABASE_URL = env.DATABASE_URL;
const DB_SCHEMA = env.DB_SCHEMA;

// Schema names are SQL identifiers and cannot be bound as parameters, so the
// value is interpolated into the startup `search_path`. Validate it once so it
// can never carry an injection payload (defense-in-depth even though it is
// env-sourced).
if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(DB_SCHEMA)) {
  throw new Error(`Invalid DB_SCHEMA "${DB_SCHEMA}": must be a plain SQL identifier`);
}

export const POOL_CONFIG = {
  max: env.DB_POOL_MAX,
  min: env.DB_POOL_MIN,
  idleTimeoutMillis: env.DB_IDLE_TIMEOUT,
  connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT,
  acquireTimeoutMillis: env.DB_ACQUIRE_TIMEOUT,
};

export const DEFAULT_STATEMENT_TIMEOUT = env.DB_STATEMENT_TIMEOUT;

let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: DATABASE_URL,
      ...POOL_CONFIG,
      // #449: apply statement_timeout as a startup parameter on every pooled
      // connection so both the plain client and the resilient client are
      // covered — not just the queries that SET it explicitly.
      statement_timeout: DEFAULT_STATEMENT_TIMEOUT,
      // #449: set search_path as a startup parameter instead of firing
      // `SET search_path` from pool.on('connect') — the pool does not await
      // that query before handing the client to a waiting caller (racy), and
      // a fire-and-forget query with no .catch is an unhandled rejection.
      options: `-c search_path=${DB_SCHEMA},public`,
    });

    // Handle pool errors
    pool.on('error', (err: Error) => {
      console.error('Unexpected error on idle PostgreSQL client', err);
    });
  }
  return pool;
}

export function isPoolInitialized(): boolean {
  return pool !== null;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
