#!/usr/bin/env node
/**
 * Assertion for the agent-integration CI job (#420).
 *
 * Verifies that the values a sandbox agent reported via heartbeat actually
 * show up in the fleet API — the end-to-end check that would have caught the
 * Go agent's fake zero-metrics.
 *
 * Usage:
 *   node scripts/assert-node-status.mjs <node-id>
 *
 * Env:
 *   DASHBOARD_URL          dashboard base URL     (default http://localhost:3005)
 *   API_KEY                Bearer key for the status endpoint (required)
 *   EXPECTED_BLOCK_HEIGHT  expected status.blockHeight  (default 12345678)
 *   EXPECTED_PEER_COUNT    expected status.peerCount    (default 17)
 *   ASSERT_RETRIES         attempts before failing      (default 6)
 *   ASSERT_RETRY_DELAY_MS  delay between attempts       (default 10000)
 */
const nodeId = process.argv[2];
if (!nodeId) {
  console.error('usage: node scripts/assert-node-status.mjs <node-id>');
  process.exit(2);
}

const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'http://localhost:3005').replace(/\/$/, '');
const API_KEY = process.env.API_KEY || '';
const EXPECTED_BLOCK_HEIGHT = parseInt(process.env.EXPECTED_BLOCK_HEIGHT || '12345678', 10);
const EXPECTED_PEER_COUNT = parseInt(process.env.EXPECTED_PEER_COUNT || '17', 10);
const RETRIES = parseInt(process.env.ASSERT_RETRIES || '6', 10);
const DELAY_MS = parseInt(process.env.ASSERT_RETRY_DELAY_MS || '10000', 10);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function check() {
  const res = await fetch(`${DASHBOARD_URL}/api/v1/nodes/${nodeId}/status`, {
    headers: API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {},
  });
  if (!res.ok) {
    return `HTTP ${res.status} from /api/v1/nodes/${nodeId}/status`;
  }
  const body = await res.json();
  const actualHeight = body?.status?.blockHeight;
  const actualPeers = body?.status?.peerCount;
  if (actualHeight !== EXPECTED_BLOCK_HEIGHT) {
    return `blockHeight: expected ${EXPECTED_BLOCK_HEIGHT}, got ${actualHeight}`;
  }
  if (actualPeers !== EXPECTED_PEER_COUNT) {
    return `peerCount: expected ${EXPECTED_PEER_COUNT}, got ${actualPeers}`;
  }
  return null;
}

for (let attempt = 1; attempt <= RETRIES; attempt++) {
  try {
    const failure = await check();
    if (!failure) {
      console.log(
        `agent-integration OK: node ${nodeId} reports blockHeight=${EXPECTED_BLOCK_HEIGHT}, peerCount=${EXPECTED_PEER_COUNT}`
      );
      process.exit(0);
    }
    console.error(`attempt ${attempt}/${RETRIES}: ${failure}`);
  } catch (err) {
    console.error(`attempt ${attempt}/${RETRIES}: ${err.message}`);
  }
  if (attempt < RETRIES) await sleep(DELAY_MS);
}

console.error(
  `agent-integration FAILED: node ${nodeId} did not report expected metrics after ${RETRIES} attempts`
);
process.exit(1);
