/**
 * Cross-Client Consensus Fingerprint — Issue #429
 *
 * Computes a deterministic "consensus fingerprint" for a block from the
 * header fields that consensus actually agrees on (parent hash, state root,
 * transactions root, receipts root, gas used, and optionally the validator
 * set / epoch), then compares fingerprints across different client
 * implementations (geth/XDC, erigon, nethermind, reth, ...).
 *
 * Why a fingerprint instead of comparing block hashes (issue #33/#474
 * already do that): the fingerprint is a digest over the individual
 * consensus-relevant fields EXCLUDING the block hash itself, so when two
 * clients disagree the report can attribute the divergence to a specific
 * component (e.g. receipts root mismatch = execution divergence, state root
 * mismatch = state transition divergence) instead of just "hashes differ".
 *
 * Layout:
 *   1. Pure canonicalization + fingerprint computation (unit-tested).
 *   2. Pure cross-client comparison / report building (unit-tested).
 *   3. JSON-RPC fetch helpers used by the API route (not unit-tested).
 *
 * Configuration (route-level, all optional):
 *   CONSENSUS_FINGERPRINT_CLIENTS  JSON array of {"name","rpcUrl"} entries.
 *                                  When unset, the route samples the primary
 *                                  RPC from lib/rpc only (status 'unattested'
 *                                  unless at least two clients respond).
 */

import { createHash } from 'crypto';

// ─────────────────────────────────────────────────────────────
// 1. Fingerprint computation (pure)
// ─────────────────────────────────────────────────────────────

/** Consensus-relevant block fields the fingerprint is computed over. */
export interface ConsensusStateFields {
  blockNumber: number;
  parentHash: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  /** Hex (0x…) or decimal quantity, as reported by the client. */
  gasUsed: string;
  /** Masternode/validator set; order-insensitive, case-insensitive. */
  validators?: string[];
  /** Consensus epoch the block belongs to, when known. */
  epoch?: number | null;
}

/** Lowercase, 0x-stripped hex; non-hex input is returned trimmed/lowercased. */
export function normalizeHex(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
}

/** Normalize a hex or decimal quantity to a decimal string (via BigInt). */
export function normalizeQuantity(value: string): string {
  const trimmed = value.trim().toLowerCase();
  try {
    return BigInt(trimmed).toString(10);
  } catch {
    return trimmed;
  }
}

/**
 * Canonical serialization of the consensus fields: fixed key order, all hex
 * normalized, validators sorted. Two clients with identical consensus state
 * must serialize to the same string regardless of RPC formatting quirks
 * (hex case, 0x prefix, gas quantity encoding, validator ordering).
 */
export function canonicalizeConsensusFields(fields: ConsensusStateFields): string {
  const validators = (fields.validators ?? [])
    .map((v) => normalizeHex(v))
    .sort();
  return JSON.stringify({
    blockNumber: fields.blockNumber,
    epoch: fields.epoch ?? null,
    gasUsed: normalizeQuantity(fields.gasUsed),
    parentHash: normalizeHex(fields.parentHash),
    receiptsRoot: normalizeHex(fields.receiptsRoot),
    stateRoot: normalizeHex(fields.stateRoot),
    transactionsRoot: normalizeHex(fields.transactionsRoot),
    validators,
  });
}

/** SHA-256 hex digest of the canonical consensus fields. */
export function computeConsensusFingerprint(fields: ConsensusStateFields): string {
  return createHash('sha256').update(canonicalizeConsensusFields(fields), 'utf8').digest('hex');
}

/** Subset of the eth_getBlockByNumber result the fingerprint needs. */
export interface RpcBlock {
  number: string;
  hash: string;
  parentHash: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  gasUsed: string;
}

/** Map a raw RPC block to consensus fields. Validators/epoch are caller-supplied. */
export function fieldsFromRpcBlock(
  block: RpcBlock,
  extra?: { validators?: string[]; epoch?: number | null }
): ConsensusStateFields {
  return {
    blockNumber: parseInt(block.number, 16),
    parentHash: block.parentHash,
    stateRoot: block.stateRoot,
    transactionsRoot: block.transactionsRoot,
    receiptsRoot: block.receiptsRoot,
    gasUsed: block.gasUsed,
    validators: extra?.validators,
    epoch: extra?.epoch ?? null,
  };
}

// ─────────────────────────────────────────────────────────────
// 2. Cross-client comparison (pure)
// ─────────────────────────────────────────────────────────────

/** One client's fingerprint sample for a given block. */
export interface ClientConsensusSample {
  client: string;
  ok: boolean;
  /** Present when ok=false. */
  error?: string;
  fields?: ConsensusStateFields;
  fingerprint?: string;
  /** The client's raw block hash, surfaced for operators (not fingerprinted). */
  blockHash?: string;
}

export type ConsensusFingerprintStatus = 'agreement' | 'divergence' | 'unattested';

export interface FingerprintFieldDivergence {
  field: keyof ConsensusStateFields;
  /** Clients whose value for this field differs from the majority value. */
  clients: string[];
}

export interface ConsensusFingerprintReport {
  blockNumber: number | null;
  status: ConsensusFingerprintStatus;
  /** Fingerprint shared by the largest group of clients, when one exists. */
  majorityFingerprint: string | null;
  /** Fraction of successful samples matching the majority fingerprint (0–1). */
  agreementRatio: number;
  groups: { fingerprint: string; clients: string[] }[];
  divergentClients: string[];
  failedClients: string[];
  /** Per-field attribution of the divergence vs the majority sample. */
  fieldDivergences: FingerprintFieldDivergence[];
  severity: 'critical' | 'warning' | 'info';
  sampledClients: number;
}

const COMPARED_FIELDS: (keyof ConsensusStateFields)[] = [
  'parentHash',
  'stateRoot',
  'transactionsRoot',
  'receiptsRoot',
  'gasUsed',
  'validators',
  'epoch',
];

function fieldValue(fields: ConsensusStateFields, field: keyof ConsensusStateFields): string {
  if (field === 'validators') {
    return JSON.stringify((fields.validators ?? []).map((v) => normalizeHex(v)).sort());
  }
  if (field === 'gasUsed') return normalizeQuantity(fields.gasUsed);
  if (field === 'epoch') return String(fields.epoch ?? null);
  if (field === 'blockNumber') return String(fields.blockNumber);
  return normalizeHex(String(fields[field] ?? ''));
}

/**
 * Compare fingerprint samples from multiple clients at one block height and
 * build the consensus fingerprint report.
 *
 * Status:
 *   - 'agreement'  — ≥2 successful samples, all fingerprints identical.
 *   - 'divergence' — ≥2 successful samples, ≥2 distinct fingerprints.
 *   - 'unattested' — fewer than 2 successful samples (nothing to compare).
 *
 * Severity mirrors the divergence detector (#33): no clear majority (chain
 * split) or more than one divergent client is critical; a single divergent
 * client against a clear majority is a warning; agreement is info.
 */
export function compareConsensusFingerprints(
  samples: ClientConsensusSample[],
  blockNumber: number | null = null
): ConsensusFingerprintReport {
  const okSamples = samples.filter((s) => s.ok && s.fingerprint);
  const failedClients = samples.filter((s) => !s.ok).map((s) => s.client);

  if (okSamples.length < 2) {
    return {
      blockNumber,
      status: 'unattested',
      majorityFingerprint: okSamples[0]?.fingerprint ?? null,
      agreementRatio: okSamples.length === 1 ? 1 : 0,
      groups: okSamples.map((s) => ({ fingerprint: s.fingerprint!, clients: [s.client] })),
      divergentClients: [],
      failedClients,
      fieldDivergences: [],
      severity: 'info',
      sampledClients: okSamples.length,
    };
  }

  // Group clients by fingerprint.
  const groups = new Map<string, string[]>();
  for (const s of okSamples) {
    const clients = groups.get(s.fingerprint!) ?? [];
    clients.push(s.client);
    groups.set(s.fingerprint!, clients);
  }
  const sortedGroups = [...groups.entries()]
    .map(([fingerprint, clients]) => ({ fingerprint, clients }))
    .sort((a, b) => b.clients.length - a.clients.length);

  if (sortedGroups.length === 1) {
    return {
      blockNumber,
      status: 'agreement',
      majorityFingerprint: sortedGroups[0]!.fingerprint,
      agreementRatio: 1,
      groups: sortedGroups,
      divergentClients: [],
      failedClients,
      fieldDivergences: [],
      severity: 'info',
      sampledClients: okSamples.length,
    };
  }

  // Divergence: majority group is the largest (ties broken by first seen).
  const majority = sortedGroups[0]!;
  const divergentClients = sortedGroups.slice(1).flatMap((g) => g.clients);
  const agreementRatio = majority.clients.length / okSamples.length;

  // Attribute the divergence: compare each divergent sample field-by-field
  // against a majority-group reference sample.
  const reference = okSamples.find((s) => s.fingerprint === majority.fingerprint);
  const fieldDivergences: FingerprintFieldDivergence[] = [];
  if (reference?.fields) {
    for (const field of COMPARED_FIELDS) {
      const refValue = fieldValue(reference.fields, field);
      const clients = okSamples
        .filter((s) => s.fingerprint !== majority.fingerprint && s.fields)
        .filter((s) => fieldValue(s.fields!, field) !== refValue)
        .map((s) => s.client);
      if (clients.length > 0) fieldDivergences.push({ field, clients });
    }
  }

  const noClearMajority = sortedGroups.length > 1 && majority.clients.length === 1;
  const severity: ConsensusFingerprintReport['severity'] =
    noClearMajority || divergentClients.length > 1 ? 'critical' : 'warning';

  return {
    blockNumber,
    status: 'divergence',
    majorityFingerprint: majority.fingerprint,
    agreementRatio,
    groups: sortedGroups,
    divergentClients,
    failedClients,
    fieldDivergences,
    severity,
    sampledClients: okSamples.length,
  };
}

// ─────────────────────────────────────────────────────────────
// 3. JSON-RPC sampling (used by the API route)
// ─────────────────────────────────────────────────────────────

export interface ConsensusClientEndpoint {
  name: string;
  rpcUrl: string;
}

const RPC_TIMEOUT_MS = 5000;

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (data.error) throw new Error(data.error.message ?? 'RPC error');
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch one client's block and compute its consensus fingerprint. */
export async function fetchConsensusFingerprint(
  client: ConsensusClientEndpoint,
  block: number | 'latest'
): Promise<ClientConsensusSample> {
  try {
    const blockParam = block === 'latest' ? 'latest' : `0x${block.toString(16)}`;
    const result = (await rpcCall(client.rpcUrl, 'eth_getBlockByNumber', [blockParam, false])) as RpcBlock | null;
    if (!result) return { client: client.name, ok: false, error: 'block not found' };
    const fields = fieldsFromRpcBlock(result);
    return {
      client: client.name,
      ok: true,
      fields,
      fingerprint: computeConsensusFingerprint(fields),
      blockHash: result.hash,
    };
  } catch (error) {
    return {
      client: client.name,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Sample all clients at one block height and build the comparison report. */
export async function collectConsensusFingerprints(
  clients: ConsensusClientEndpoint[],
  block: number | 'latest'
): Promise<ConsensusFingerprintReport> {
  const samples = await Promise.all(clients.map((c) => fetchConsensusFingerprint(c, block)));
  const blockNumber = samples.find((s) => s.ok)?.fields?.blockNumber ?? null;
  return compareConsensusFingerprints(samples, blockNumber);
}

/**
 * Client list for the route: CONSENSUS_FINGERPRINT_CLIENTS as a JSON array
 * of {"name","rpcUrl"}; invalid JSON or a non-array yields an empty list and
 * the caller falls back to the primary RPC.
 */
export function parseConsensusClients(raw: string | undefined): ConsensusClientEndpoint[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c): c is { name: string; rpcUrl: string } =>
        !!c && typeof c.name === 'string' && typeof c.rpcUrl === 'string'
      )
      .map((c) => ({ name: c.name, rpcUrl: c.rpcUrl }));
  } catch {
    return [];
  }
}
