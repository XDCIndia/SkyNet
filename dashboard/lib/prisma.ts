/**
 * Prisma Client singleton (issue #370 — incremental Prisma adoption).
 *
 * Use this for NEW features and services so database access gets
 * compile-time validated models from prisma/schema.prisma. Existing
 * raw-SQL access (lib/db/client.ts) is untouched and remains the right
 * tool for complex or performance-critical queries (stats views,
 * lateral joins, PL/pgSQL functions) — also available through Prisma as
 * `prisma.$queryRaw` when a Prisma connection is preferred.
 *
 * Connection: reads DATABASE_URL, same as lib/db/client.ts; queries are
 * scoped to the `skynet` schema via the datasource `schemas` setting.
 * The client connects lazily, so importing this module is safe in tests
 * and at build time.
 *
 * Regenerate the client after editing prisma/schema.prisma:
 *   npm run prisma:generate
 */

import { PrismaClient } from '@prisma/client';

// Cache the client on globalThis so Next.js dev-mode hot reloads and
// worker-based route handlers don't exhaust Postgres connections.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma: PrismaClient =
  globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

export default prisma;
