-- Migration 163 (down): roll back treasury watch + multisig config-drift
-- monitor (Issue #758). Alerts already fired by the poller are kept
-- (history); only the watch registry / cached state is dropped.

DROP TABLE IF EXISTS skynet.treasury_wallets;
