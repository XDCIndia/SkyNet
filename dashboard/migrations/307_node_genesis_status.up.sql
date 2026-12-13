-- 307 (#1327): per-node genesis classification for chains that declare a genesis hash in lib/chains.ts.
-- 'match' | 'mismatch' | NULL (not checked yet / older telemetry). Nullable, no default: ADD COLUMN stays metadata-only on the large nodes table.
-- Written by the GenesisCheck worker (lib/genesis-check.ts); 'mismatch' nodes are left out of the stats node feed and the chain head.
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS genesis_status TEXT;
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS genesis_checked_at TIMESTAMPTZ;
