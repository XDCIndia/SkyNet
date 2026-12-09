'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { PqChip as Chip, PqStatusResult } from '@/lib/pq-status';

function usePq(chainId: number) {
  const [data, setData] = useState<PqStatusResult | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setData(null); setFailed(false);
    fetch(`/api/v1/chain/pq-status?chainId=${chainId}`)
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(j => live && setData(j.data))
      .catch(() => live && setFailed(true));
    return () => { live = false; };
  }, [chainId]);
  return { data, failed };
}

const COLORS: Record<Chip, string> = {
  'PQ: full': '#16a34a', 'PQ: consensus': '#2563eb', Classical: '#d97706', Unknown: '#6b7280',
};

export function PqChipView({ chip }: { chip: Chip }) {
  const c = COLORS[chip];
  return <span title="Post-quantum status, per layer in the PQ panel" style={{ border: `1px solid ${c}`, color: c, borderRadius: 999, padding: '0 7px', fontSize: 10, fontWeight: 600, whiteSpace: 'nowrap' }}>{chip}</span>;
}

/** Chip only (chain list / header). Fetches /api/v1/chain/pq-status. */
export function PqChip({ chainId }: { chainId: number }) {
  const { data } = usePq(chainId);
  return <PqChipView chip={data?.chip ?? 'Unknown'} />;
}

type Lens = 'all' | 'pq' | 'classical' | 'unknown' | 'mismatch';
type Row = PqStatusResult['rows'][number];

/** Map a layer row onto the Observatory status palette (same squares and legend as "Live reporting sample"). */
const pqClass = (r: Row) =>
  r.mismatch ? 'offline' : r.status === 'PQ' ? 'healthy' : r.status === 'PQ – non-standard params' ? 'behind' : r.status === 'Classical' ? 'attention' : 'unmeasured';
const LEGEND: [string, string][] = [['healthy', 'Post-quantum'], ['behind', 'PQ, non-standard params'], ['attention', 'Classical'], ['unmeasured', 'Unknown'], ['offline', 'Declared ≠ measured']];
const inLens = (r: Row, lens: Lens) =>
  lens === 'all' || (lens === 'pq' ? r.status.startsWith('PQ') : lens === 'classical' ? r.status === 'Classical' : lens === 'unknown' ? r.status === 'Unknown' : r.mismatch);
const LAYER_TEXT: Record<string, string> = {
  block_signature: 'Block signature', validator_keys: 'Validator keys', attestation_aggregation: 'Vote / attestation aggregation',
  execution_transactions: 'Execution transactions', contract_verifiers: 'Contract verifiers (precompiles)', p2p_handshake: 'P2P handshake', rpc_tls: 'RPC TLS',
};

/** Per-layer PQ status, laid out like the Observatory "Live reporting sample" canvas. */
export function PqPanel({ chainId }: { chainId: number }) {
  const { data, failed } = usePq(chainId);
  const [lens, setLens] = useState<Lens>('all');
  const rows = data?.rows ?? [];
  const lenses: [Lens, string][] = [['all', 'All layers'], ['pq', 'Post-quantum'], ['classical', 'Classical'], ['unknown', 'Unknown'], ['mismatch', 'Mismatch']];
  const spec = data ? Object.entries(data.forkSpec).filter(([k]) => !k.endsWith('_SIZE_PQ')) : [];
  return (
    <section className="obs-canvas obs-pq" aria-label="Post-quantum status">
      <div className="obs-canvas-heading">
        <div>
          <p>{data ? `POST-QUANTUM STATUS · MEASURED ${data.measuredAt.slice(11, 19)} UTC` : 'POST-QUANTUM STATUS'}</p>
          <h2>Per-layer cryptography. {data && <PqChipView chip={data.chip} />}</h2>
          <span>One card, one layer. Measured from the chain, mapped to its NIST standard. <Link href={`/network/pq-progress?net=${chainId}`}>PQ progress across chains ↗</Link></span>
        </div>
      </div>
      {failed && <p className="obs-pq-note">PQ status unavailable.</p>}
      {!data && !failed && <p className="obs-pq-note">Measuring…</p>}
      {data && <>
        <div className="obs-lenses" aria-label="Highlight layers">{lenses.map(([key, text]) =>
          <button key={key} aria-pressed={lens === key} onClick={() => setLens(key)}>{text}<span>{rows.filter(r => inLens(r, key)).length}</span></button>)}</div>
        <div className="obs-groups">{rows.map(r => {
          const dim = !inLens(r, lens);
          return <div key={r.layer} className={`obs-node-group obs-pq-card${dim ? ' is-dimmed' : ''}`}>
            <div className="obs-group-title"><span>{LAYER_TEXT[r.layer] ?? r.layer}</span><small>{r.status}</small></div>
            <div className="obs-pixels"><i className={`obs-pixel obs-status-${pqClass(r)}`} title={`${LAYER_TEXT[r.layer] ?? r.layer} · ${r.status}`} /></div>
            <dl className="obs-pq-facts">
              <dt>Scheme</dt><dd>{r.scheme ?? '—'}{r.declared && <small>declared: {r.declared.label}{r.declared.scheduledAtBlock != null ? ` · from block ${r.declared.scheduledAtBlock.toLocaleString('en-US')}` : ''}</small>}</dd>
              <dt>Standard</dt><dd>{r.standard ?? '—'}</dd>
              <dt>Conformance</dt><dd>{r.conformance}</dd>
              <dt>Evidence</dt><dd>{r.mismatch && <strong role="alert">Declared and measured disagree. </strong>}{r.evidence.value}</dd>
            </dl>
            <p>{r.evidence.source} · {r.evidence.origin}</p>
          </div>;
        })}</div>
        <div className="obs-legend">{LEGEND.map(([c, text]) => <span key={c}><i className={`obs-status-${c}`} />{text}</span>)}
          <small>{spec.length ? `Fork spec${data.forkSpecSource === 'declared' ? ' (declared)' : ''}: ${spec.map(([k, v]) => `${k}=${v}`).join(' · ')}` : 'No beacon fork spec measured for this chain.'}{data.errors.length ? ` · Errors: ${data.errors.join('; ')}` : ''}</small>
        </div>
      </>}
    </section>
  );
}
