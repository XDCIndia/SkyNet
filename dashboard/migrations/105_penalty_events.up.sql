-- Migration 105 (up): penalty / slashing radar (Issue #471).
--
-- Records XDPoS penalty events observed from chain data. SkyNet diffs the
-- penalized set reported by XDPoS_getMasternodesByNumber (epoch = 900 blocks,
-- quorum 73/108) between observations and appends a row per transition:
--   'penalized' — address entered the chain's Penalty list
--   'released'  — address left the chain's Penalty list (back to standby/active)
--
-- Gap (documented in the PR): per-slot missed-seal attribution is NOT
-- derivable from the public RPC helpers available today — that needs the
-- agent-side epochDuty feed from the parent issue. This table stores only
-- epoch-granularity, chain-observable penalty transitions.

CREATE TABLE IF NOT EXISTS skynet.penalty_events (
  id           BIGSERIAL PRIMARY KEY,
  address      TEXT NOT NULL,             -- 0x-prefixed lowercase coinbase address
  epoch        INTEGER NOT NULL,
  block_number BIGINT,                    -- chain height when observed (NULL if unknown)
  event_type   TEXT NOT NULL CHECK (event_type IN ('penalized', 'released')),
  details      JSONB NOT NULL DEFAULT '{}'::jsonb,
  detected_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT penalty_events_unique UNIQUE (address, epoch, event_type)
);

CREATE INDEX IF NOT EXISTS idx_penalty_events_detected_at
  ON skynet.penalty_events (detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_penalty_events_address_epoch
  ON skynet.penalty_events (address, epoch DESC);
CREATE INDEX IF NOT EXISTS idx_penalty_events_type
  ON skynet.penalty_events (event_type, detected_at DESC);
