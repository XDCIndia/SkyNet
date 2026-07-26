-- Rollback for #732: ingestion idempotency keys
DROP INDEX IF EXISTS skynet.idx_ingestion_idempotency_first_seen;
DROP INDEX IF EXISTS skynet.idx_ingestion_idempotency_key_fingerprint;
DROP TABLE IF EXISTS skynet.ingestion_idempotency;
