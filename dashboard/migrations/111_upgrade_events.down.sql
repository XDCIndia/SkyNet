-- Migration 111 (down): drop the protocol-upgrade descriptor table.

DROP TRIGGER IF EXISTS update_protocol_upgrades_updated_at ON skynet.protocol_upgrades;
DROP TABLE IF EXISTS skynet.protocol_upgrades;

DELETE FROM skynet.migrations WHERE name = '111_upgrade_events';
