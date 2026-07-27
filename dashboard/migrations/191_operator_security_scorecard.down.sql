-- Migration 187 (down): drop the operator security scorecard history (#684).

DROP TABLE IF EXISTS skynet.operator_security_assessments;
