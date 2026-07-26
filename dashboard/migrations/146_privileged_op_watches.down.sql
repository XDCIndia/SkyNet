-- Migration 146 (down): drop the privileged-operation watch table (Issue #745).

DROP TABLE IF EXISTS skynet.privileged_op_watches;
