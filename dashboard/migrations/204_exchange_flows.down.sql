-- Migration 204 (down): roll back exchange reserve, whale-flow and dormancy
-- monitoring (Issue #676). Alerts already fired by the poller are kept
-- (history); only the watch registries, snapshots, events and scan cursor
-- are dropped.

DROP TABLE IF EXISTS skynet.exchange_flow_state;
DROP TABLE IF EXISTS skynet.dormancy_watches;
DROP TABLE IF EXISTS skynet.whale_flow_events;
DROP TABLE IF EXISTS skynet.exchange_reserve_snapshots;
DROP TABLE IF EXISTS skynet.exchange_wallets;
