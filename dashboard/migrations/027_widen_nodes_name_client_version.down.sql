-- Migration 027: widen_nodes_name_client_version
-- Down
-- Shrinking back can fail if longer values were stored meanwhile; truncate to
-- be safe. Views are dropped/recreated for the same dependency reason as Up.

DROP VIEW IF EXISTS skynet.v_stats_network;
DROP VIEW IF EXISTS skynet.v_stats_nodes;

UPDATE skynet.nodes SET name = left(name, 100) WHERE length(name) > 100;
UPDATE skynet.nodes SET client_version = left(client_version, 100) WHERE length(client_version) > 100;

ALTER TABLE skynet.nodes
  ALTER COLUMN name TYPE varchar(100);

ALTER TABLE skynet.nodes
  ALTER COLUMN client_version TYPE varchar(100);

-- Recreate the views (identical definitions to migration 025).
\ir 025_stats_views.up.sql
