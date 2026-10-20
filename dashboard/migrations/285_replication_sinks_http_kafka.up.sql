-- 285: allow 'http' and 'kafka' replication sink types (#1133).
-- Migration 186 constrained type to ('s3','postgres'). 'kafka' is delivered
-- through the Confluent REST Proxy over HTTP (lib/replication-sinks.ts).
ALTER TABLE skynet.replication_sinks DROP CONSTRAINT IF EXISTS replication_sinks_type_check;
ALTER TABLE skynet.replication_sinks
  ADD CONSTRAINT replication_sinks_type_check CHECK (type IN ('s3', 'postgres', 'http', 'kafka'));
