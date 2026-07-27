-- Rollback for issue #704 (migration 182).

DROP TABLE IF EXISTS skynet.rpc_meter_events;
