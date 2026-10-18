# ADR-011: Schema Source of Truth

- **Status:** Accepted
- **Date:** 2026-10-18
- **Issue:** [#1098](https://github.com/XDCIndia/SkyNet/issues/1098)

SkyNet uses no ORM. `dashboard/migrations/` is the only place DDL is written; the runner (`lib/db/migrate.ts`) scans only that directory. `dashboard/lib/db/schema.sql` is a `pg_dump` artifact, not hand-edited, and `npm run schema:check` verifies it against the migrations. DDL kept anywhere else (`lib/db/migrations/`, `alerts-schema.sql`, ad-hoc `migration_*.sql`) never runs and causes drift (#1042); Prisma was unused (0 importers) and opened a second connection path outside the #818 pool limit, so it is removed. Known remainders: `lib/db/schema-skynet.sql` is still read by `__tests__/lib/stats-views.test.ts` and goes when that test loads from migrations; `docs/886-migration/` moves with #886.
