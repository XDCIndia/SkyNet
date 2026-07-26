# Prisma (incremental adoption — issue #370)

Prisma is being introduced **incrementally** to stop database schema drift:
`schema.prisma` gives compile-time validated models and a single, centralized
description of the `skynet` PostgreSQL schema. Nothing about the existing
raw-SQL data layer (`lib/db/*`) changes.

## Layout

- `prisma/schema.prisma` — models mirroring the current `skynet` schema
  (raw SQL migrations `dashboard/migrations/001–123` + the canonical dump
  `dashboard/lib/db/schema.sql`).
- `lib/prisma.ts` — cached `PrismaClient` singleton. Import it in new code:

  ```ts
  import { prisma } from '@/lib/prisma';

  const node = await prisma.node.findUnique({ where: { id } });
  ```

## Rules of engagement

1. **New features/services** use the Prisma client (`lib/prisma.ts`).
2. **Raw SQL stays** for complex or performance-critical queries — the stats
   views (`v_stats_nodes`, `v_stats_network`, …), lateral joins, PL/pgSQL
   functions and triggers are not modeled in Prisma on purpose. Use the
   existing `lib/db/client.ts` pool or `prisma.$queryRaw`.
3. **Partial/expression indexes and CHECK constraints** that Prisma cannot
   express (e.g. the active-alert fingerprint dedup) remain in SQL migrations.

## Schema changes going forward

The existing SQL migration runner (`npm run db:migrate`) remains the source of
truth for the *current* tables. For **new tables / new schema changes**:

1. Edit `prisma/schema.prisma`.
2. Generate a migration SQL file without applying it, then review it:

   ```bash
   npx prisma migrate diff \
     --from-schema-datasource prisma/schema.prisma \
     --to-schema-datamodel prisma/schema.prisma \
     --script
   ```

   (Or use `prisma migrate dev` on a scratch database once the team is ready
   to fully switch the migration ledger over to Prisma Migrations.)
3. Keep `schema.prisma` in sync with any change made through the legacy SQL
   migrations until the cutover is complete — drift between the two is the
   bug this issue is meant to kill.
4. Regenerate the client: `npm run prisma:generate` (also runs automatically
   on `npm install` via the `postinstall` script).

## Useful commands

```bash
npm run prisma:validate   # check schema.prisma
npm run prisma:generate   # regenerate the typed client
npx prisma migrate status # (future) migration ledger status
```
