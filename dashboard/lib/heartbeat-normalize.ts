/**
 * #772 — heartbeat payload shape reconciliation.
 *
 * The Go agent (`agent/main.go`) emits a **flat, snake_case** heartbeat body:
 *
 *   { "node_id": "...", "cpu_pct": 12.5, "disk_iops": 340, "os": "linux", ... }
 *
 * Both heartbeat routes, however, read a **nested, camelCase** shape:
 *
 *   { "nodeId": "...", "system": { "cpuPercent": 12.5, "diskIops": 340 },
 *     "os": { "type": "linux" }, ... }
 *
 * Nothing bridged the two, so every host I/O and bandwidth metric the agent
 * computes (`disk_read_bps`, `disk_write_bps`, `disk_iops`, `net_rx_bps`,
 * `net_tx_bps` — the #699 gopsutil family) was silently discarded, and the
 * primary route additionally rejected the body outright because its required
 * `nodeId` field never matched the agent's `node_id`.
 *
 * This module normalizes the agent's native shape into the canonical one. It
 * follows the precedent already set for `config_drift`, which the route schema
 * accepts under both spellings.
 *
 * Rules:
 *  - Canonical (camelCase / already-nested) values always win; this only fills
 *    gaps, so existing senders are unaffected.
 *  - A payload already in canonical shape passes through structurally
 *    unchanged.
 *  - Only finite numbers are mapped into numeric fields, so malformed input
 *    fails validation downstream rather than being coerced here.
 *  - Unrecognised keys are left in place for the downstream schema to strip.
 */

/** Scalar keys that move from a flat snake_case key to a top-level camelCase key. */
const TOP_LEVEL_ALIASES: Record<string, string> = {
  node_id: 'nodeId',
  block_height: 'blockHeight',
  peer_count: 'peerCount',
  is_syncing: 'isSyncing',
  sync_progress: 'syncProgress',
  rpc_latency_ms: 'rpcLatencyMs',
  chain_id: 'chainId',
  genesis_hash: 'genesisHash',
  health_score: 'healthScore',
  client_type: 'clientType',
  client_version: 'clientVersion',
  node_type: 'nodeType',
  gas_price: 'gasPrice',
  docker_image: 'dockerImage',
};

/** Numeric keys that move from a flat snake_case key into the `system` object. */
const SYSTEM_ALIASES: Record<string, string> = {
  cpu_pct: 'cpuPercent',
  mem_pct: 'memoryPercent',
  disk_pct: 'diskPercent',
  disk_used_gb: 'diskUsedGb',
  disk_total_gb: 'diskTotalGb',
  // #699 host I/O & bandwidth rates — the family that was being dropped.
  disk_read_bps: 'diskReadBps',
  disk_write_bps: 'diskWriteBps',
  disk_iops: 'diskIops',
  net_rx_bps: 'netRxBps',
  net_tx_bps: 'netTxBps',
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Normalizes a heartbeat body from the Go agent's flat snake_case shape into
 * the nested camelCase shape both heartbeat routes expect.
 *
 * Non-object input is returned untouched so the caller's own validation still
 * produces its normal error.
 */
export function normalizeHeartbeatBody(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;

  const body: Record<string, unknown> = { ...raw };

  // Flat scalars -> canonical top-level keys. Canonical value wins.
  for (const [snake, camel] of Object.entries(TOP_LEVEL_ALIASES)) {
    if (body[camel] === undefined && body[snake] !== undefined) {
      body[camel] = body[snake];
    }
  }

  // Flat metrics -> nested `system`. Existing system values win.
  const existingSystem = isPlainObject(body.system) ? body.system : undefined;
  const system: Record<string, unknown> = { ...(existingSystem ?? {}) };
  let mappedSystemField = false;

  for (const [snake, camel] of Object.entries(SYSTEM_ALIASES)) {
    if (system[camel] !== undefined) continue;
    const value = body[snake];
    if (typeof value === 'number' && Number.isFinite(value)) {
      system[camel] = value;
      mappedSystemField = true;
    }
  }

  if (existingSystem !== undefined || mappedSystemField) {
    body.system = system;
  }

  // The agent sends `os` as a plain string (runtime.GOOS) plus a sibling
  // `arch`, whereas the route expects an object. A string here would fail
  // validation, so lift it into the object form.
  // #837: the agent's flat top-level `peer_details` object carries the
  // admin_peers-derived peer list + client-diversity tally the
  // [id]/heartbeat route's peer_snapshots writer needs. Only the key needs
  // renaming — its own fields are already the camelCase shape the writer
  // reads directly (ip/client/clientVersion/caps/direction,
  // diversity.{geth,erigon,nethermind,reth,unknown}); see agent/xdc_health.go
  // PeerDetail/PeerDiversity.
  if (body.peerDetails === undefined && isPlainObject(body.peer_details)) {
    body.peerDetails = body.peer_details;
  }

  // #1170/#1179-#1184: the agent's host_health block keeps its own snake_case
  // inner shape (lib/host-health.ts validates it); only the key is renamed.
  if (body.hostHealth === undefined && isPlainObject(body.host_health)) {
    body.hostHealth = body.host_health;
  }

  if (typeof body.os === 'string') {
    const osObj: Record<string, unknown> = { type: body.os };
    if (typeof body.arch === 'string') osObj.arch = body.arch;
    body.os = osObj;
  } else if (isPlainObject(body.os)) {
    if (body.os.arch === undefined && typeof body.arch === 'string') {
      body.os = { ...body.os, arch: body.arch };
    }
  }
  // #1155: lift the agent's flat `virtual` flag into os.virtual.
  if (typeof body.virtual === 'boolean') {
    const osObj = isPlainObject(body.os) ? body.os : {};
    if (osObj.virtual === undefined) body.os = { ...osObj, virtual: body.virtual };
  }

  return body;
}

export default normalizeHeartbeatBody;
