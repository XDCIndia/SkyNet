# Database Migrations

Single migration path: the runner in `lib/db/migrate.ts` is the only supported
way to apply migrations. Do **not** load `lib/db/schema.sql` directly and do
not apply files by hand with `psql` — both bypass the `schema_migrations`
ledger.

## Conventions

- Files are named `NNN_name.up.sql` with an optional paired `NNN_name.down.sql`.
- The numeric ID `NNN` must be **unique** across the directory. Two `.up.sql`
  files sharing an ID used to silently shadow each other (#453); the runner
  now fails loudly on duplicates.
- Loose `NNN_name.sql` files (no `.up`/`.down` suffix) are ignored by the
  runner and block startup.
- Write idempotent SQL (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT
  EXISTS`, `CREATE OR REPLACE ...`) so renumbering and replays are safe.

## Running

```bash
npm run db:migrate            # apply all pending migrations
npm run db:migrate:status     # show applied/pending
npm run db:migrate:down       # roll back the last migration
```

After adding or changing a migration, regenerate the canonical schema dump so
the CI schema-drift gate stays green:

```bash
npm run schema:dump           # writes lib/db/schema.sql
```

See `docs/AGENCY-AGENTS-PLAYBOOK.md` §"Single migration path" for the full
convention.
