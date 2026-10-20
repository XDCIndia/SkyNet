DROP INDEX IF EXISTS skynet.idx_nodes_registration_pending;
ALTER TABLE skynet.nodes DROP CONSTRAINT IF EXISTS nodes_registration_status_check;
ALTER TABLE skynet.nodes DROP COLUMN IF EXISTS registration_status;
DROP TABLE IF EXISTS skynet.registration_attempts;
