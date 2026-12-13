/**
 * Per-chain post-quantum status (#1268). Pure functions first (unit-tested),
 * then a small fetch layer with a 60 s in-memory cache. Nothing is persisted.
 */
import { CLASSICAL_PK_BYTES, CLASSICAL_SIG_BYTES, SCHEMES, conformanceOf, sigMatches, type Conformance, type Standard } from './pq-standards';
import { parseQcFromExtraData, parseV2Rounds, isEpochSwitchByRound, ECDSA_SIG, MLDSA65_SIG, type QcInfo } from './qc-extra-data';
import { recordSlot, decodeHeader, parseValidators, summarizeRegistry, REGISTRY_RECORDS, type RegistryMeasure, type RoleRecord } from './pq-key-registry';
import { PQ_DECLARATIONS, PQ_LAYERS, type ChainPqDecl, type LayerDecl, type PqLayer } from './pq-declarations';
import { PRECOMPILE_VECTORS } from './pq-precompile-vectors';
import { TLS_PROXY_LABEL, HYBRID_GROUP, isFreshProbe, probeAgeMs, TLS_PROBE_STALE_AFTER_MS, type StoredProbe } from './pq-probe/classify';
import { latestProbes } from './pq-layer-store';
import { getChainConfig } from './chains';

export type PqStatus = 'PQ' | 'PQ – non-standard params' | 'Classical' | 'Unknown';
export type PqChip = 'PQ: consensus' | 'PQ: full' | 'Classical' | 'Unknown';

export interface PqRow {
  layer: PqLayer;
  status: PqStatus;
  scheme: string | null;
  standard: Standard;
  conformance: Conformance;
  evidence: { value: string; /** 'measured' = SkyNet observed it; 'reported' = the node said so (not independently observed). */
    source: 'measured' | 'reported' | 'spec' | 'declared' | 'none'; origin: string; measuredAt: string | null;
    /** Which hop a measurement speaks for (rpc_tls: 'cdn-edge' or 'edge-proxy'; never 'node', a client cannot prove it). */
    scope?: 'edge-proxy' | 'cdn-edge' | 'node' | 'consensus-set' | 'unknown';
    /** Where the measurement was taken from (for example the probe's region). */
    vantage?: string };
  declared: { scheme: string; label: string; note?: string; scheduledAtBlock?: number } | null;
  /** Declared and measured disagree (render red). */
  mismatch: boolean;
}

export interface BeaconMeasure {
  version: string | null;
  sigBytes: number | null;
  pkBytes: number | null;
  proofBytes: number | null;
  attestations: number;
  attestationsWithSig: number;
  attSigBytes: number | null;
  spec: Record<string, string>;
}
export interface ElMeasure { blockNumber: number; txTypes: string[]; /** XDPoS V2 QC from extraData; null when absent/unparseable. */ qc?: QcInfo | null;
  /** Byte length of the header seal (`validator` field): 65 = ECDSA, 3,374 = ECDSA + ML-DSA-65. */ sealBytes?: number | null;
  /** Set when txTypes were gathered over recent blocks because the latest had none. */ txFrom?: number }

/** Outcome of one eth_call probe of a verify precompile: the 32-byte answer to a valid and to a tampered vector (true = 1, false = 0, null = anything else). */
export interface PrecompileProbe { address: string; label: string; valid: boolean | null; tampered: boolean | null }
export interface PrecompileMeasure { blockNumber: number; probes: PrecompileProbe[] }

export interface PqStatusResult {
  chainId: number;
  chip: PqChip;
  rows: PqRow[];
  forkSpec: Record<string, string>;
  /** Where forkSpec came from: read from the beacon API, or declared for the chain. */
  forkSpecSource: 'beacon' | 'declared' | null;
  /** #1327: declared (never measured) network facts, e.g. transport, plus the spec link. */
  declared?: Record<string, string>;
  measuredAt: string;
  /** Execution head block read for this measurement (null when no RPC answered). */
  headBlock?: number | null;
  errors: string[];
}

const hexBytes = (h: unknown): number | null =>
  typeof h === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(h) ? (h.length - 2) / 2 : null;

const SPEC_KEYS = /^(PQ_FORK_VERSION|PQ_FORK_EPOCH|MAX_ATTESTATIONS_PQ|MAX_COMMITTEES_PER_SLOT_PQ|ATTESTATION_SUBNET_COUNT_PQ|AGGREGATE_DUE_BPS_PQ|MIN_ATTESTATION_INCLUSION_DELAY_PQ|.*_SIZE_PQ)$/;

/** Reduce the three beacon responses to the numbers we need. Any input may be null. */
export function parseBeacon(block: any, validator: any, spec: any): BeaconMeasure {
  const body = block?.data?.message?.body ?? block?.data?.body ?? {};
  const atts: any[] = Array.isArray(body.attestations) ? body.attestations : [];
  const withSig = atts.filter(a => a && a.signature != null);
  const specOut: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec?.data ?? {})) if (SPEC_KEYS.test(k)) specOut[k] = String(v);
  return {
    version: typeof block?.version === 'string' ? block.version : null,
    sigBytes: hexBytes(block?.data?.signature),
    pkBytes: hexBytes(validator?.data?.validator?.pubkey),
    proofBytes: hexBytes(body.proof),
    attestations: atts.length,
    attestationsWithSig: withSig.length,
    attSigBytes: withSig.length ? hexBytes(withSig[0].signature) : null,
    spec: specOut,
  };
}

export function parseElBlock(block: any): ElMeasure | null {
  if (!block || !Array.isArray(block.transactions)) return null;
  const types = new Set<string>();
  for (const t of block.transactions) types.add(typeof t?.type === 'string' ? t.type : '0x0');
  return { blockNumber: Number(block.number), txTypes: [...types].sort(), qc: parseQcFromExtraData(block.extraData), sealBytes: hexBytes(block.validator) };
}

const EL_CLASSICAL_TYPES = new Set(['0x0', '0x1', '0x2', '0x3', '0x4']);

function mkRow(layer: PqLayer, decl: LayerDecl | undefined, p: Partial<PqRow> & { evidence: PqRow['evidence'] }): PqRow {
  const spec = decl ? SCHEMES[decl.scheme] : undefined;
  return {
    layer, status: 'Unknown', scheme: null, standard: null, conformance: 'unverified', mismatch: false,
    declared: decl && spec ? { scheme: decl.scheme, label: spec.label, note: decl.note, scheduledAtBlock: decl.scheduledAtBlock } : null,
    ...p,
  };
}

/** Classify a measured length against known classical sizes and the declaration. */
function classifyLen(layer: PqLayer, len: number, kind: 'sig' | 'pk', decl: LayerDecl | undefined, ev: PqRow['evidence']): PqRow {
  const classicalSet = kind === 'sig' ? CLASSICAL_SIG_BYTES : CLASSICAL_PK_BYTES;
  const d = decl ? SCHEMES[decl.scheme] : undefined;
  const declaredPq = !!d && !d.classical;
  if (classicalSet.includes(len)) {
    const id = kind === 'sig' ? (len === 65 ? 'ecdsa' : 'bls') : len === 48 ? 'bls' : 'ecdsa';
    return mkRow(layer, decl, { status: 'Classical', scheme: SCHEMES[id]?.label ?? id, evidence: ev, mismatch: declaredPq });
  }
  if (!d || d.classical) {
    return mkRow(layer, decl, { status: 'Unknown', evidence: { ...ev, origin: ev.origin + ' · no scheme declared for this layer' } });
  }
  const m = kind === 'sig' ? sigMatches(d, len) : d.pk ? d.pk.includes(len) : null;
  if (m === false) return mkRow(layer, decl, { status: 'Unknown', scheme: d.label, standard: d.standard, evidence: ev, mismatch: true });
  return mkRow(layer, decl, {
    status: decl!.nonStandard ? 'PQ – non-standard params' : 'PQ',
    scheme: d.label, standard: d.standard,
    conformance: decl!.nonStandard ? 'non-standard' : conformanceOf(decl!.scheme, !!decl!.paramCheckPassed),
    evidence: ev,
  });
}

export function buildPqStatus(args: {
  chainId: number;
  decl: ChainPqDecl | undefined;
  beacon: BeaconMeasure | null;
  el: ElMeasure | null;
  /** Why a measurement is missing: 'no endpoint configured' or an error message. */
  beaconWhy?: string;
  elWhy?: string;
  registry?: RegistryMeasure | null;
  registryWhy?: string;
  precompiles?: PrecompileMeasure | null;
  precompilesWhy?: string;
  /** Latest stored rpc_tls probe results (one per target and region); null/undefined = none read. */
  tls?: StoredProbe[] | null;
  tlsWhy?: string;
  now?: Date;
  errors?: string[];
}): PqStatusResult {
  const { chainId, decl, beacon, el } = args;
  const at = (args.now ?? new Date()).toISOString();
  const none = (why: string): PqRow['evidence'] => ({ value: 'not measured', source: 'none', origin: why, measuredAt: null });
  const bWhy = args.beaconWhy ?? 'no endpoint configured';
  const rows: PqRow[] = PQ_LAYERS.map((layer): PqRow => {
    const ld = decl?.layers[layer];
    const declaredEv = (why: string): PqRow['evidence'] =>
      ld ? { value: `declared ${SCHEMES[ld.scheme]?.label ?? ld.scheme}${ld.scheduledAtBlock != null ? ` from block ${ld.scheduledAtBlock.toLocaleString('en-US')}` : ''}${ld.note ? ` (${ld.note})` : ''}`, source: 'declared', origin: `${why} · declared`, measuredAt: null } : none(why);
    const bm = (v: string, origin: string): PqRow['evidence'] => ({ value: v, source: 'measured', origin: `beacon API ${origin}`, measuredAt: at });
    switch (layer) {
      case 'block_signature':
        if (beacon?.sigBytes != null) return classifyLen(layer, beacon.sigBytes, 'sig', ld, bm(`${beacon.sigBytes.toLocaleString('en-US')} B`, '/eth/v2/beacon/blocks/head data.signature'));
        if (el?.sealBytes != null && el.sealBytes > 0) {
          const n = (v: number) => v.toLocaleString('en-US');
          const hybrid = el.sealBytes === ECDSA_SIG + MLDSA65_SIG;
          const ev: PqRow['evidence'] = {
            value: `seal in block ${n(el.blockNumber)}: ${n(el.sealBytes)} B` + (hybrid ? ` (${ECDSA_SIG} B ECDSA + ${n(MLDSA65_SIG)} B ML-DSA-65)` : ''),
            source: 'measured', origin: `eth_getBlockByNumber latest validator field (block ${n(el.blockNumber)})`, measuredAt: at,
          };
          if (hybrid) return classifyLen(layer, MLDSA65_SIG, 'sig', ld, ev);
          if (el.sealBytes === ECDSA_SIG) {
            if (ld?.scheduledAtBlock != null && el.blockNumber < ld.scheduledAtBlock) return mkRow(layer, ld, { evidence: { ...ev, source: 'declared', measuredAt: null, origin: ev.origin + ' · classical until the scheduled block' } });
            return classifyLen(layer, ECDSA_SIG, 'sig', ld, ev);
          }
          return mkRow(layer, ld, { evidence: { ...ev, value: ev.value + ' (unrecognised seal size)' } });
        }
        return mkRow(layer, ld, { evidence: declaredEv(beacon ? 'signature missing from beacon response' : el ? 'no seal in latest block' : (args.elWhy ?? bWhy)) });
      case 'validator_keys':
        if (beacon?.pkBytes != null) return classifyLen(layer, beacon.pkBytes, 'pk', ld, bm(`${beacon.pkBytes} B`, '/eth/v1/beacon/states/head/validators/0 pubkey'));
        if (args.registry && decl?.keyRegistry) {
          const m = args.registry; const kr = decl.keyRegistry;
          const known = (id: number) => kr.algs[id] !== undefined;
          const schemeIds = Object.keys(m.byAlg).map(Number);
          const n = (v: number) => v.toLocaleString('en-US');
          const roleTxt = kr.roles.map((r) => `${r} ${m.perRole[r] ?? 0}`).join(', ');
          const ev: PqRow['evidence'] = {
            value: `${n(m.total)} registered PQ keys for ${n(m.validators)} validators (${roleTxt}); ${n(m.covered)}/${n(m.validators)} hold ${m.required.join(' + ')}${m.validatorsFromBlock != null ? `; validator list from epoch-switch block ${n(m.validatorsFromBlock)}${m.epochStartRound != null ? ` (epoch switch found by round, start round ${n(m.epochStartRound)})` : ''}` : ''}`,
            source: 'measured', origin: `eth_getStorageAt registry ${kr.address} (block ${n(m.blockNumber)}, ${m.validatorsFromBlock != null ? `key epoch ${n(m.epoch)} = switch block ${n(m.validatorsFromBlock)} / ${kr.epochLength}` : `epoch ${n(m.epoch)}`})`, measuredAt: at,
          };
          const d = ld ? SCHEMES[ld.scheme] : undefined;
          if (m.total === 0) return mkRow(layer, ld, { status: 'Classical', scheme: SCHEMES.ecdsa?.label ?? 'ECDSA', evidence: ev, mismatch: !!d && !d.classical && (ld!.scheduledAtBlock ?? 0) <= m.blockNumber });
          if (!schemeIds.every(known) || (ld && schemeIds.some((id) => kr.algs[id] !== ld.scheme))) return mkRow(layer, ld, { evidence: ev, mismatch: true });
          if (m.validators > 0 && m.covered === m.validators && d) {
            return mkRow(layer, ld, { status: ld!.nonStandard ? 'PQ – non-standard params' : 'PQ', scheme: d.label, standard: d.standard, conformance: ld!.nonStandard ? 'non-standard' : conformanceOf(ld!.scheme, !!ld!.paramCheckPassed), evidence: ev });
          }
          return mkRow(layer, ld, { evidence: ev });
        }
        return mkRow(layer, ld, { evidence: declaredEv(beacon ? 'pubkey missing from beacon response' : args.registryWhy ?? bWhy) });
      case 'attestation_aggregation': {
        const s = ld ? SCHEMES[ld.scheme] : undefined;
        if (beacon && beacon.proofBytes && beacon.attestationsWithSig === 0) {
          return mkRow(layer, ld, {
            status: 'PQ', scheme: s ? `aggregate proof · ${s.label}` : 'aggregate proof', standard: s?.standard ?? null,
            conformance: conformanceOf(ld?.scheme, !!ld?.paramCheckPassed),
            evidence: bm(`attestations[].signature absent (${beacon.attestations} attestations); body.proof = ${beacon.proofBytes.toLocaleString('en-US')} B`, '/eth/v2/beacon/blocks/head'),
          });
        }
        if (beacon && beacon.attSigBytes != null) {
          return classifyLen(layer, beacon.attSigBytes, 'sig', ld, bm(`attestation signature ${beacon.attSigBytes} B`, '/eth/v2/beacon/blocks/head'));
        }
        if (!beacon && el?.qc && el.qc.signatures > 0) {
          const qc = el.qc;
          const n = (v: number) => v.toLocaleString('en-US');
          const ev: PqRow['evidence'] = {
            value: `QC in block ${n(el.blockNumber)} (certifies ${n(qc.certifies)}): ${qc.signatures} × ${n(qc.sigLens[0]!)} B`
              + (qc.kind === 'hybrid' ? ` (${ECDSA_SIG} B ECDSA + ${n(MLDSA65_SIG)} B ML-DSA-65)` : ''),
            source: 'measured', origin: `eth_getBlockByNumber latest extraData (block ${n(el.blockNumber)})`, measuredAt: at,
          };
          if (qc.kind === 'hybrid') return classifyLen(layer, MLDSA65_SIG, 'sig', ld, ev);
          if (qc.kind === 'ecdsa') {
            if (ld?.scheduledAtBlock != null && el.blockNumber <= ld.scheduledAtBlock) return mkRow(layer, ld, { evidence: { ...ev, source: 'declared', measuredAt: null, origin: ev.origin + ' · classical until the scheduled block' } });
            return classifyLen(layer, ECDSA_SIG, 'sig', ld, ev);
          }
          return mkRow(layer, ld, { evidence: { ...ev, value: ev.value + ' (unrecognised signature size)' } });
        }
        return mkRow(layer, ld, { evidence: beacon ? bm('no attestation signature or proof observed', '/eth/v2/beacon/blocks/head') : declaredEv(el ? 'no V2 QC in latest block extraData' : (args.elWhy ?? bWhy)) });
      }
      case 'execution_transactions': {
        const ev = (v: string): PqRow['evidence'] => ({ value: v, source: 'measured', origin: el?.txFrom != null ? `eth_getBlockByNumber blocks ${el.txFrom}–${el.blockNumber}` : `eth_getBlockByNumber latest (block ${el?.blockNumber})`, measuredAt: at });
        if (el && el.txTypes.length && el.txTypes.every(t => EL_CLASSICAL_TYPES.has(t))) {
          const d = ld ? SCHEMES[ld.scheme] : undefined;
          return mkRow(layer, ld, { status: 'Classical', scheme: SCHEMES.ecdsa?.label ?? 'ECDSA', evidence: ev(`tx types ${el.txTypes.join(', ')}`), mismatch: !!d && !d.classical && ld!.scheduledAtBlock == null });
        }
        if (el && !el.txTypes.length && ld) return mkRow(layer, ld, { evidence: declaredEv(el.txFrom != null ? `no transactions in blocks ${el.txFrom}–${el.blockNumber}` : 'no transactions in latest block') });
        if (el) return mkRow(layer, ld, { evidence: ev(el.txTypes.length ? `unrecognised tx types ${el.txTypes.join(', ')}` : el.txFrom != null ? 'no transactions in the recent blocks checked' : 'no transactions in latest block') });
        return mkRow(layer, ld, { evidence: declaredEv(args.elWhy ?? 'no endpoint configured') });
      }
      case 'contract_verifiers': {
        const pm = args.precompiles;
        if (pm && pm.probes.length) {
          const n = (v: number) => v.toLocaleString('en-US');
          const word = (b: boolean | null) => (b === true ? 'accepted' : b === false ? 'rejected' : 'unexpected answer');
          const ev: PqRow['evidence'] = {
            value: pm.probes.map((p) => `${p.label} (${p.address.slice(0, 2)}…${p.address.slice(-3)}): valid vector ${word(p.valid)}, tampered vector ${word(p.tampered)}`).join('; '),
            source: 'measured', origin: `eth_call at latest (block ${n(pm.blockNumber)}), known-answer vectors`, measuredAt: at,
          };
          const sound = pm.probes.every((p) => p.valid === true && p.tampered === false);
          const d = ld ? SCHEMES[ld.scheme] : undefined;
          if (sound && d) return mkRow(layer, ld, { status: ld!.nonStandard ? 'PQ – non-standard params' : 'PQ', scheme: d.label, standard: d.standard, conformance: ld!.nonStandard ? 'non-standard' : conformanceOf(ld!.scheme, !!ld!.paramCheckPassed), evidence: ev });
          // A verifier that rejects a good signature, accepts a bad one or answers oddly is wrong once its block has passed.
          return mkRow(layer, ld, { evidence: ev, mismatch: true });
        }
        return mkRow(layer, ld, { evidence: declaredEv(args.precompilesWhy ?? (decl?.verifyPrecompiles ? (el ? 'precompile probe not run' : (args.elWhy ?? 'no endpoint configured')) : 'no probe configured')) });
      }
      case 'rpc_tls':
        // Only chains with a configured TLS probe read the probe store; the others keep the declared-only row.
        if (decl?.tlsProbe) return tlsRow(ld, args.tls ?? null, args.now ?? new Date(), args.tlsWhy, declaredEv);
        return mkRow(layer, ld, { evidence: declaredEv('not measurable over the public RPC · from the network configuration') });
      default:
        // p2p_handshake: nothing to read from the public RPC. The row shows the declaration and says so.
        return mkRow(layer, ld, { evidence: declaredEv('not measurable over the public RPC · from the network configuration') });
    }
  });
  return {
    chainId, chip: chipOf(rows), rows, forkSpec: beacon?.spec ?? decl?.forkSpec ?? {}, forkSpecSource: beacon ? 'beacon' : decl?.forkSpec ? 'declared' : null, declared: declaredFacts(chainId, decl), measuredAt: at, headBlock: el?.blockNumber ?? null, errors: args.errors ?? [],
  };
}

const certIsPq = (k: string | null) => !!k && /ml-dsa|slh-dsa|dilithium/i.test(k);
const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/**
 * rpc_tls row from the stored active probes. Never reads the network.
 *   PQ        every target's last probe is fresh (15 min) and negotiated a hybrid group
 *   Classical any fresh probe completed with a non-hybrid group (a successful measurement showing classical)
 *   Unknown   anything else: no result, a failed probe, a stale probe, or a runtime that could not offer the group
 * The label says what was seen: the public endpoint, whose TLS a proxy terminates.
 */
export function tlsRow(ld: LayerDecl | undefined, probes: StoredProbe[] | null, now: Date, why: string | undefined, declaredEv: (why: string) => PqRow['evidence']): PqRow {
  const layer: PqLayer = 'rpc_tls';
  if (!probes || !probes.length) return mkRow(layer, ld, { evidence: declaredEv(why ?? 'no TLS probe result in the last hour (the probe is not running or not configured)') });
  const decisive = (p: StoredProbe) => isFreshProbe(p, now) && p.ok && p.result.status !== 'Unknown';
  const good = probes.filter(decisive);
  const bad = probes.filter((p) => !decisive(p));
  const classical = good.filter((p) => p.result.status === 'Classical');
  const oldest = probes.reduce((a, p) => (Date.parse(p.probedAt) < Date.parse(a.probedAt) ? p : a));
  const measuredAt = new Date(oldest.probedAt).toISOString();
  const vantage = [...new Set(probes.map((p) => p.region))].sort().join(', ');
  const scope: NonNullable<PqRow['evidence']['scope']> = probes.some((p) => p.result.scope === 'cdn-edge') ? 'cdn-edge' : probes.some((p) => p.result.scope === 'edge-proxy') ? 'edge-proxy' : 'unknown';
  const d = ld ? SCHEMES[ld.scheme] : undefined;
  const declaredPq = !!d && !d.classical;
  if (!classical.length && bad.length) {
    const reasons = bad.map((p) => `${p.targetLabel}: ${!isFreshProbe(p, now) ? `last probe ${minutes(probeAgeMs(p, now))} min old (limit ${minutes(TLS_PROBE_STALE_AFTER_MS)} min)` : p.result.reason ?? 'probe did not complete'}`);
    return mkRow(layer, ld, { evidence: declaredEv(`TLS probe not usable (${reasons.join('; ')})`) });
  }
  const shown = classical.length ? classical : good;
  const certPq = shown.every((p) => certIsPq(p.result.certKey));
  const label = classical.length ? 'Public RPC endpoint negotiated a classical key exchange (no PQ group)'
    : scope === 'unknown' ? `PQ key exchange at the public endpoint (terminator not identified), ${certPq ? 'PQ' : 'classical'} certificate`
    : certPq ? TLS_PROXY_LABEL.replace('classical certificate', 'PQ certificate') : TLS_PROXY_LABEL;
  const parts = shown.map((p) => {
    const r = p.result;
    const acc = r.classicalAccepted === true ? 'classical clients also accepted' : r.classicalAccepted === false ? 'classical-only clients refused' : 'classical-only clients not tested';
    return `${p.targetLabel}: ${r.group} over ${r.protocol === 'TLSv1.3' ? 'TLS 1.3' : r.protocol ?? 'TLS'}, ${r.certKey ?? 'unknown key type'} certificate; ${acc}`;
  });
  const ev: PqRow['evidence'] = {
    value: `${label}. ${parts.join('; ')}. The node's own leg and any CDN-to-origin leg are not observable by this probe.`,
    source: 'measured', origin: `TLS probe of the configured public RPC endpoint · ${label}`, measuredAt, scope, vantage,
  };
  if (classical.length) return mkRow(layer, ld, { status: 'Classical', scheme: classical[0]!.result.group, evidence: ev, mismatch: declaredPq });
  return mkRow(layer, ld, { status: 'PQ', scheme: d?.label ?? HYBRID_GROUP, standard: d?.standard ?? null, conformance: ld ? conformanceOf(ld.scheme, !!ld.paramCheckPassed) : 'unverified', evidence: ev });
}

const isPq = (s: PqStatus) => s === 'PQ' || s === 'PQ – non-standard params';

/** Chip rule: consensus PQ + exec PQ = full; consensus PQ only = consensus; block sig classical = Classical. */
export function chipOf(rows: PqRow[]): PqChip {
  const get = (l: PqLayer) => rows.find(r => r.layer === l)?.status ?? 'Unknown';
  const sig = get('block_signature');
  const consensusPq = isPq(sig) && !(['validator_keys', 'attestation_aggregation'] as PqLayer[]).some(l => get(l) === 'Classical');
  if (consensusPq) return isPq(get('execution_transactions')) ? 'PQ: full' : 'PQ: consensus';
  if (sig === 'Classical') return 'Classical';
  return 'Unknown';
}

// ---- fetch layer ----------------------------------------------------------

const TTL_MS = 60_000;
const cache = new Map<number, { at: number; value: PqStatusResult }>();

/**
 * Sent on every measurement request. Some RPC hosts sit behind a proxy that refuses
 * generic library user agents (HTTP 403), so SkyNet identifies itself instead of relying on the runtime default.
 */
export const PQ_FETCH_USER_AGENT = 'SkyNet-PQ-status/1.0 (+https://skynet.xdcindia.com)';

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const headers = new Headers(init?.headers);
  if (!headers.has('User-Agent')) headers.set('User-Agent', PQ_FETCH_USER_AGENT);
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(8000), cache: 'no-store' }).catch((e: any) => {
    // undici reports every network failure as "fetch failed"; the cause code (ENOTFOUND, ECONNREFUSED, ...) says which one. Never the host.
    const code = e?.cause?.code ?? (e?.name === 'TimeoutError' ? 'timeout' : null);
    throw new Error(code ? `${e.message} (${code})` : e.message);
  });
  if (!res.ok) throw new Error(`${new URL(url).pathname} -> HTTP ${res.status}`);
  return res.json();
}

const rpcBatch = (url: string, calls: [string, unknown[]][]): Promise<any[]> =>
  getJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))) })
    .then((out) => { if (!Array.isArray(out) || out.length !== calls.length) throw new Error('bad batch response'); return [...out].sort((a, b) => a.id - b.id).map((x) => x.result); });

const TX_WINDOW = 10;

/** The latest block often has no transactions; look at up to TX_WINDOW earlier blocks so the tx-type row has evidence. */
async function widenTxWindow(url: string, el: ElMeasure): Promise<void> {
  const from = Math.max(0, el.blockNumber - TX_WINDOW);
  const nums = Array.from({ length: el.blockNumber - from }, (_, i) => from + i);
  if (!nums.length) return;
  const blocks = await rpcBatch(url, nums.map((n) => ['eth_getBlockByNumber', ['0x' + n.toString(16), true]]));
  const types = new Set<string>(el.txTypes);
  for (const b of blocks) for (const t of parseElBlock(b)?.txTypes ?? []) types.add(t);
  el.txTypes = [...types].sort();
  el.txFrom = from;
}

/** Validator list per endpoint, keyed by the epoch's start round: it cannot change inside an epoch. */
const validatorMemo = new Map<string, { startRound: number; validators: string[]; from: number }>();

/**
 * Find the epoch-switch block of the epoch that contains block `at`, by round: the first block whose round is
 * at or past the epoch's start round. Rounds grow by at least one per block, so it lies in
 * [at - (round - startRound), at]; a binary search over that range needs about log2(epochLength) header reads.
 */
async function findEpochSwitch(url: string, epochLength: number, at: number, atHeader: any): Promise<{ block: number; header: any; startRound: number }> {
  const header = async (n: number) => (await rpcBatch(url, [['eth_getBlockByNumber', ['0x' + n.toString(16), false]]]))[0];
  const rounds = (h: any, n: number) => {
    const r = parseV2Rounds(h?.extraData);
    if (!r) throw new Error(`no XDPoS V2 round in the header of block ${n}`);
    return r;
  };
  const top = rounds(atHeader, at);
  const startRound = top.round - (top.round % epochLength);
  if (isEpochSwitchByRound(top, epochLength)) return { block: at, header: atHeader, startRound };
  let lo = Math.max(0, at - (top.round - startRound));
  let hi = at; // invariant: round(hi) >= startRound
  const seen = new Map<number, any>([[at, atHeader]]);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const h = await header(mid);
    seen.set(mid, h);
    if (rounds(h, mid).round >= startRound) hi = mid; else lo = mid + 1;
  }
  const h = seen.get(lo) ?? await header(lo);
  const r = rounds(h, lo);
  if (!isEpochSwitchByRound(r, epochLength)) throw new Error(`no epoch switch found by round for start round ${startRound} (block ${lo} is round ${r.round})`);
  return { block: lo, header: h, startRound };
}

/**
 * Read the role-key registry at (head - 2): validators from the epoch-switch header of the current epoch
 * (found by round, not by block number), then one batch of header words.
 */
export async function measureRegistry(url: string, kr: NonNullable<ChainPqDecl['keyRegistry']>, head: number): Promise<RegistryMeasure> {
  const at = Math.max(0, head - 2);
  const [atHeader] = await rpcBatch(url, [['eth_getBlockByNumber', ['0x' + at.toString(16), false]]]);
  const top = parseV2Rounds(atHeader?.extraData);
  const memo = validatorMemo.get(url);
  let validators: string[]; let from: number; let startRound: number;
  if (top && memo && memo.startRound === top.round - (top.round % kr.epochLength)) ({ validators, from, startRound } = memo);
  else {
    const sw = await findEpochSwitch(url, kr.epochLength, at, atHeader);
    validators = parseValidators(sw.header?.validators); from = sw.block; startRound = sw.startRound;
    if (!validators.length) throw new Error(`epoch-switch block ${sw.block} (start round ${sw.startRound}) has no validator list`);
    validatorMemo.set(url, { startRound, validators, from });
  }
  const calls: [string, unknown[]][] = [];
  for (const v of validators) for (let r = 0; r < kr.roles.length; r++) for (let k = 0; k < REGISTRY_RECORDS; k++) calls.push(['eth_getStorageAt', [kr.address, recordSlot(v, r, k), '0x' + at.toString(16)]]);
  const words = await rpcBatch(url, calls);
  let i = 0;
  const records: (RoleRecord | null)[][][] = validators.map(() => kr.roles.map(() => Array.from({ length: REGISTRY_RECORDS }, () => decodeHeader(words[i++]))));
  // Key validity counts epochs by the switch block number (the registry's epoch_index = switchBlock / epochLength),
  // while the switch itself is found by round.
  const m = summarizeRegistry(kr, at, validators.length, records, Math.floor(from / kr.epochLength));
  m.validatorsFromBlock = from;
  m.epochStartRound = startRound;
  return m;
}

const PROBE_TTL_MS = 10 * 60_000;
const probeCache = new Map<string, { at: number; value: PrecompileMeasure }>();

const flipBit = (hex: string, byte: number): string => {
  const at = byte * 2;
  return hex.slice(0, at) + (parseInt(hex.slice(at, at + 2), 16) ^ 1).toString(16).padStart(2, '0') + hex.slice(at + 2);
};
const answer = (w: unknown): boolean | null =>
  typeof w !== 'string' || !/^0x[0-9a-f]{64}$/i.test(w) ? null : /^0x0{63}1$/i.test(w) ? true : /^0x0{64}$/i.test(w) ? false : null;

/** eth_call input for a precompile: pk ‖ sig ‖ msg. `tampered` flips one bit of signature byte 10. */
export function precompileInput(vector: string, tampered: boolean): string {
  const v = PRECOMPILE_VECTORS[vector];
  if (!v) throw new Error(`no precompile vector ${vector}`);
  return '0x' + v.pk + (tampered ? flipBit(v.sig, 10) : v.sig) + v.msg;
}

/**
 * Call each declared verify precompile with a known-valid and a tampered vector, at `latest`.
 * Cached 10 min per endpoint: the answer only changes with a client upgrade, and the payloads are large.
 */
export async function measurePrecompiles(url: string, probes: NonNullable<ChainPqDecl['verifyPrecompiles']>, head: number, now = Date.now()): Promise<PrecompileMeasure> {
  const hit = probeCache.get(url);
  if (hit && now - hit.at < PROBE_TTL_MS) return hit.value;
  const calls: [string, unknown[]][] = [];
  for (const p of probes) for (const bad of [false, true]) calls.push(['eth_call', [{ to: p.address, data: precompileInput(p.vector, bad) }, 'latest']]);
  const out = await rpcBatch(url, calls);
  // An RPC error (undefined result) is not a verifier answer: fail the probe instead of reading it as one.
  if (out.some((w) => w === undefined)) throw new Error('eth_call returned an error');
  const value: PrecompileMeasure = { blockNumber: head, probes: probes.map((p, i) => ({ address: p.address, label: p.label, valid: answer(out[2 * i]), tampered: answer(out[2 * i + 1]) })) };
  probeCache.set(url, { at: now, value });
  return value;
}

/** Declared facts for the panel: the declaration's own table plus the registry's spec link. */
function declaredFacts(chainId: number, decl: ChainPqDecl | undefined): Record<string, string> | undefined {
  const out = { ...(decl?.declared ?? {}), ...(getChainConfig(chainId).specUrl ? { Spec: getChainConfig(chainId).specUrl as string } : {}) };
  return Object.keys(out).length ? out : undefined;
}

export async function getPqStatus(chainId: number, now = new Date()): Promise<PqStatusResult> {
  const hit = cache.get(chainId);
  if (hit && now.getTime() - hit.at < TTL_MS) return hit.value;
  const decl = PQ_DECLARATIONS[chainId];
  const errors: string[] = [];
  const beaconUrl = decl?.beaconEnvKey ? process.env[decl.beaconEnvKey]?.split(',')[0]?.trim().replace(/\/$/, '') : undefined;
  // #1327: env var wins; a chain with a registry referenceRpcUrl falls back to it.
  const rpcUrl = (decl?.rpcEnvKey ? process.env[decl.rpcEnvKey]?.split(',')[0]?.trim() : undefined) || getChainConfig(chainId).referenceRpcUrl || undefined;
  let beacon: BeaconMeasure | null = null;
  let el: ElMeasure | null = null;
  let beaconWhy: string | undefined;
  let elWhy: string | undefined;
  if (beaconUrl) {
    try {
      const [block, validator, spec] = await Promise.all([
        getJson(`${beaconUrl}/eth/v2/beacon/blocks/head`),
        getJson(`${beaconUrl}/eth/v1/beacon/states/head/validators/0`).catch((e: Error) => (errors.push(e.message), null)),
        getJson(`${beaconUrl}/eth/v1/config/spec`).catch((e: Error) => (errors.push(e.message), null)),
      ]);
      beacon = parseBeacon(block, validator, spec);
    } catch (e: any) { beaconWhy = `beacon measurement failed: ${e.message}`; errors.push(beaconWhy); }
  }
  if (rpcUrl) {
    try {
      const j = await getJson(rpcUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['latest', true] }) });
      el = parseElBlock(j?.result);
      if (!el) elWhy = 'RPC returned no block';
      else if (!el.txTypes.length && decl?.layers.execution_transactions) await widenTxWindow(rpcUrl, el).catch((e: Error) => errors.push(`tx window: ${e.message}`));
    } catch (e: any) { elWhy = `RPC measurement failed: ${e.message}`; errors.push(elWhy); }
  }
  let registry: RegistryMeasure | null = null;
  let registryWhy: string | undefined;
  if (rpcUrl && el && decl?.keyRegistry) {
    try { registry = await measureRegistry(rpcUrl, decl.keyRegistry, el.blockNumber); }
    catch (e: any) { registryWhy = `registry read failed: ${e.message}`; errors.push(registryWhy); }
  }
  let precompiles: PrecompileMeasure | null = null;
  let precompilesWhy: string | undefined;
  const pcDecl = decl?.layers.contract_verifiers;
  if (rpcUrl && el && decl?.verifyPrecompiles) {
    if (pcDecl?.scheduledAtBlock != null && el.blockNumber < pcDecl.scheduledAtBlock) precompilesWhy = `head ${el.blockNumber.toLocaleString('en-US')} is before the precompile block ${pcDecl.scheduledAtBlock.toLocaleString('en-US')}`;
    else {
      try { precompiles = await measurePrecompiles(rpcUrl, decl.verifyPrecompiles, el.blockNumber, now.getTime()); }
      catch (e: any) { precompilesWhy = `precompile probe failed: ${e.message}`; errors.push(precompilesWhy); }
    }
  }
  let tls: StoredProbe[] | null = null;
  let tlsWhy: string | undefined;
  if (decl?.tlsProbe) {
    try { tls = await latestProbes(chainId, 'rpc_tls'); }
    catch { tlsWhy = 'TLS probe results could not be read'; errors.push(tlsWhy); }
  }
  const value = buildPqStatus({ chainId, decl, beacon, el, beaconWhy, elWhy, registry, registryWhy, precompiles, precompilesWhy, tls, tlsWhy, now, errors });
  cache.set(chainId, { at: now.getTime(), value });
  return value;
}
