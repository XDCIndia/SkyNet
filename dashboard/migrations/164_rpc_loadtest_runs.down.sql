-- Migration 164 (down): drop RPC load-test run results (Issue #754).

DROP TABLE IF EXISTS skynet.rpc_loadtest_runs;
