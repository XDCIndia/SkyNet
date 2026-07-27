-- Migration 175 (down): drop the reward payout audit table (Issue #741).

DROP TABLE IF EXISTS skynet.reward_payout_audits;
