-- Dev-only init: create the skynet schema so migrations have a home.
-- Actual table definitions come from `npm run db:migrate`.
CREATE SCHEMA IF NOT EXISTS skynet;
