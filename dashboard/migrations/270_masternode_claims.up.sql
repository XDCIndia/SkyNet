-- Migration 270 (up): masternode ownership claims by signed message (#1157).
--
-- masternode_claim_challenges: one row per issued challenge. The nonce is the
-- primary key and `used_at` burns it on the first accepted signature, so a
-- replayed signature is rejected. Challenges expire (expires_at).
-- masternode_claims: the verified claim — the signer recovered from an EIP-191
-- personal_sign signature matched the owner (0x88 validator contract) or the
-- coinbase address. One row per masternode address.

CREATE TABLE IF NOT EXISTS skynet.masternode_claim_challenges (
  nonce       TEXT PRIMARY KEY,
  address     TEXT NOT NULL,
  operator_id TEXT,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_masternode_claim_challenges_address
  ON skynet.masternode_claim_challenges (address, created_at DESC);

CREATE TABLE IF NOT EXISTS skynet.masternode_claims (
  address     TEXT PRIMARY KEY,
  operator_id TEXT,
  signer      TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
