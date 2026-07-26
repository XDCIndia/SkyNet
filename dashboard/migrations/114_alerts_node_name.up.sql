-- Migration 114 (up): widen skynet.alerts.node_name for pubkey-named nodes.
--
-- nodes.name was widened to VARCHAR(160) (migration 027) for besu/reth nodes
-- identifying by 130-char enode pubkey, but alerts.node_name stayed at 100.
-- The canonical alert engine (#498) failed every alert insert for those nodes
-- ("value too long for type character varying(100)"), and the repeated
-- failures held the shared DB circuit breaker open site-wide.

ALTER TABLE skynet.alerts ALTER COLUMN node_name TYPE VARCHAR(160);
