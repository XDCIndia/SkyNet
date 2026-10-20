-- Rollback of 285. http/kafka sinks are deleted first, otherwise the old
-- constraint cannot be re-added.
DELETE FROM skynet.replication_sinks WHERE type IN ('http', 'kafka');
ALTER TABLE skynet.replication_sinks DROP CONSTRAINT IF EXISTS replication_sinks_type_check;
ALTER TABLE skynet.replication_sinks
  ADD CONSTRAINT replication_sinks_type_check CHECK (type IN ('s3', 'postgres'));
