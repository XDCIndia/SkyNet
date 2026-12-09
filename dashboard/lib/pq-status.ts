/**
 * Per-chain post-quantum status (#1268). Pure functions first (unit-tested),
 * then a small fetch layer with a 60 s in-memory cache. Nothing is persisted.
 */
import { CLASSICAL_PK_BYTES, CLASSICAL_SIG_BYTES, SCHEMES, conformanceOf, sigMatches, type Conformance, type Standard } from './pq-standards';
import { parseQcFromExtraData, ECDSA_SIG, MLDSA65_SIG, type QcInfo } from './qc-extra-data';
import { PQ_DECLARATIONS, PQ_LAYERS, type ChainPqDecl, type LayerDecl, type PqLayer } from './pq-declarations';

export type PqStatus = 'PQ' | 'PQ – non-standard params' | 'Classical' | 'Unknown';
export type PqChip = 'PQ: consensus' | 'PQ: full' | 'Classical' | 'Unknown';

export interface PqRow {
  layer: PqLayer;
  status: PqStatus;
  scheme: string | null;
  standard: Standard;
  conformance: Conformance;
  evidence: { value: string; source: 'measured' | 'spec' | 'declared' | 'none'; origin: string; measuredAt: string | null };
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
export interface ElMeasure { blockNumber: number; txTypes: string[]; /** XDPoS V2 QC from extraData; null when absent/unparseable. */ qc?: QcInfo | null }

export interface PqStatusResult {
  chainId: number;
  chip: PqChip;
  rows: PqRow[];
  forkSpec: Record<string, string>;
  measuredAt: string;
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
  return { blockNumber: Number(block.number), txTypes: [...types].sort(), qc: parseQcFromExtraData(block.extraData) };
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
      ld ? { value: `declared ${SCHEMES[ld.scheme]?.label ?? ld.scheme}${ld.scheduledAtBlock != null ? ` from block ${ld.scheduledAtBlock.toLocaleString('en-US')}` : ''}${ld.note ? ` (${ld.note})` : ''}`, source: 'declared', origin: `${why} · declared, scheduled`, measuredAt: null } : none(why);
    const bm = (v: string, origin: string): PqRow['evidence'] => ({ value: v, source: 'measured', origin: `beacon API ${origin}`, measuredAt: at });
    switch (layer) {
      case 'block_signature':
        if (beacon?.sigBytes != null) return classifyLen(layer, beacon.sigBytes, 'sig', ld, bm(`${beacon.sigBytes.toLocaleString('en-US')} B`, '/eth/v2/beacon/blocks/head data.signature'));
        if (el?.qc && el.qc.signatures > 0) {
          const qc = el.qc;
          const n = (v: number) => v.toLocaleString('en-US');
          const ev: PqRow['evidence'] = {
            value: `QC in block ${n(el.blockNumber)} (certifies ${n(qc.certifies)}): ${qc.signatures} × ${n(qc.sigLens[0]!)} B`
              + (qc.kind === 'hybrid' ? ` (${ECDSA_SIG} B ECDSA + ${n(MLDSA65_SIG)} B ML-DSA-65)` : ''),
            source: 'measured', origin: `eth_getBlockByNumber latest extraData (block ${n(el.blockNumber)})`, measuredAt: at,
          };
          if (qc.kind === 'hybrid') return classifyLen(layer, MLDSA65_SIG, 'sig', ld, ev);
          if (qc.kind === 'ecdsa') {
            if (ld?.scheduledAtBlock != null && el.blockNumber < ld.scheduledAtBlock) return mkRow(layer, ld, { evidence: { ...ev, source: 'declared', measuredAt: null, origin: ev.origin + ' · classical until the scheduled block' } });
            return classifyLen(layer, ECDSA_SIG, 'sig', ld, ev);
          }
          return mkRow(layer, ld, { evidence: { ...ev, value: ev.value + ' (unrecognised signature size)' } });
        }
        return mkRow(layer, ld, { evidence: declaredEv(beacon ? 'signature missing from beacon response' : el ? 'no V2 QC in latest block extraData' : (args.elWhy ?? bWhy)) });
      case 'validator_keys':
        if (beacon?.pkBytes != null) return classifyLen(layer, beacon.pkBytes, 'pk', ld, bm(`${beacon.pkBytes} B`, '/eth/v1/beacon/states/head/validators/0 pubkey'));
        return mkRow(layer, ld, { evidence: declaredEv(beacon ? 'pubkey missing from beacon response' : bWhy) });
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
        return mkRow(layer, ld, { evidence: beacon ? bm('no attestation signature or proof observed', '/eth/v2/beacon/blocks/head') : declaredEv(bWhy) });
      }
      case 'execution_transactions': {
        const ev = (v: string): PqRow['evidence'] => ({ value: v, source: 'measured', origin: `eth_getBlockByNumber latest (block ${el?.blockNumber})`, measuredAt: at });
        if (el && el.txTypes.length && el.txTypes.every(t => EL_CLASSICAL_TYPES.has(t))) {
          const d = ld ? SCHEMES[ld.scheme] : undefined;
          return mkRow(layer, ld, { status: 'Classical', scheme: SCHEMES.ecdsa?.label ?? 'ECDSA', evidence: ev(`tx types ${el.txTypes.join(', ')}`), mismatch: !!d && !d.classical && ld!.scheduledAtBlock == null });
        }
        if (el) return mkRow(layer, ld, { evidence: ev(el.txTypes.length ? `unrecognised tx types ${el.txTypes.join(', ')}` : 'no transactions in latest block') });
        return mkRow(layer, ld, { evidence: declaredEv(args.elWhy ?? 'no endpoint configured') });
      }
      default:
        return mkRow(layer, ld, { evidence: declaredEv('not measurable from SkyNet') });
    }
  });
  return {
    chainId, chip: chipOf(rows), rows, forkSpec: beacon?.spec ?? {}, measuredAt: at, errors: args.errors ?? [],
  };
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

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000), cache: 'no-store' });
  if (!res.ok) throw new Error(`${new URL(url).pathname} -> HTTP ${res.status}`);
  return res.json();
}

export async function getPqStatus(chainId: number, now = new Date()): Promise<PqStatusResult> {
  const hit = cache.get(chainId);
  if (hit && now.getTime() - hit.at < TTL_MS) return hit.value;
  const decl = PQ_DECLARATIONS[chainId];
  const errors: string[] = [];
  const beaconUrl = decl?.beaconEnvKey ? process.env[decl.beaconEnvKey]?.split(',')[0]?.trim().replace(/\/$/, '') : undefined;
  const rpcUrl = decl?.rpcEnvKey ? process.env[decl.rpcEnvKey]?.split(',')[0]?.trim() : undefined;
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
    } catch (e: any) { elWhy = `RPC measurement failed: ${e.message}`; errors.push(elWhy); }
  }
  const value = buildPqStatus({ chainId, decl, beacon, el, beaconWhy, elWhy, now, errors });
  cache.set(chainId, { at: now.getTime(), value });
  return value;
}
