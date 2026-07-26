-- Migration 160 (down): drop operator registry + attributions (#646).

DROP TABLE IF EXISTS skynet.operator_attributions;
DROP TABLE IF EXISTS skynet.operators;
