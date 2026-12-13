'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { PqStatusResult } from '@/lib/pq-status';
import type { PqcBadgeResult } from '@/lib/pqc-badge-server';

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

/** One fetch per chain per 60 s, shared by every badge and panel on the page. */
const badgeCache = new Map<number, { at: number; p: Promise<PqcBadgeResult> }>();
function loadBadge(chainId: number): Promise<PqcBadgeResult> {
  const hit = badgeCache.get(chainId);
  if (hit && Date.now() - hit.at < 60_000) return hit.p;
  const p = fetch(`/api/v1/chain/pqc-badge?chainId=${chainId}`).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then(j => j.data as PqcBadgeResult);
  badgeCache.set(chainId, { at: Date.now(), p });
  p.catch(() => badgeCache.delete(chainId));
  return p;
}
function usePqc(chainId: number) {
  const [data, setData] = useState<PqcBadgeResult | null>(null);
  useEffect(() => { let live = true; setData(null); loadBadge(chainId).then(d => live && setData(d)).catch(() => {}); return () => { live = false; }; }, [chainId]);
  return data;
}

/** Calm chip: green border only for Verified, grey for Declared / Unknown. */
export function PqcBadgeView({ data, chainId }: { data: PqcBadgeResult | null; chainId: number }) {
  const verified = data?.verification === 'verified';
  const text = data ? data.badge : 'Unknown · Declared';
  const color = verified ? '#16a34a' : '#6b7280';
  return <Link href={`/?net=${chainId}#pqc`} prefetch={false}
    onClick={e => { const el = document.getElementById('pqc'); if (el) { e.preventDefault(); el.querySelector('details')?.setAttribute('open', ''); el.scrollIntoView({ behavior: 'smooth' }); history.replaceState(null, '', `#pqc`); } }}
    title="Post-quantum compliance: click for the evidence"
    style={{ border: `1px solid ${color}`, color, borderRadius: 999, padding: '0 7px', fontSize: 10, fontWeight: 600, whiteSpace: 'nowrap', textDecoration: 'none' }}>{text}</Link>;
}

/** PQC compliance badge (chain list, chain header, upgrades page). Fetches /api/v1/chain/pqc-badge. */
export function PqChip({ chainId }: { chainId: number }) {
  return <PqcBadgeView data={usePqc(chainId)} chainId={chainId} />;
}

/** Details under the layer cards: reasons, activation blocks, test vectors, not covered, last check, history. */
function PqcDetails({ data }: { data: PqcBadgeResult }) {
  const { acvp, blockRange } = data.checks;
  const n = (v: number) => v.toLocaleString('en-US');
  return <div className="obs-pq-facts" style={{ marginTop: 14 }}>
    <dt>Badge</dt><dd>{data.badge}{data.reasons.length > 0 && <small>Declared because: {data.reasons.join('; ')}</small>}</dd>
    <dt>Activations</dt><dd>{data.activations.length ? data.activations.map(a => `${a.name}: block ${a.block == null ? 'not scheduled' : n(a.block)}`).join(' · ') : 'none listed'}<small><Link href={`/network/upgrades?net=${data.chainId}`}>Fork schedule ↗</Link></small></dd>
    <dt>Test vectors</dt><dd>NIST ACVP: {acvp.passed}/{acvp.ran} cases pass; {acvp.tamperedRejected}/{acvp.tamperedTotal} tampered inputs rejected<small>{acvp.source} @ {acvp.commit.slice(0, 7)} · {acvp.sets.map(s => `${s.scheme} ${s.passed}/${s.total}`).join(', ')}</small></dd>
    <dt>Not covered</dt><dd><ul style={{ margin: 0, paddingLeft: 14 }}>{data.notCovered.map(t => <li key={t}>{t}</li>)}</ul></dd>
    <dt>Last check</dt><dd>{data.lastCheckedAt.slice(0, 19).replace('T', ' ')} UTC{blockRange && ` · blocks ${n(blockRange.from)}–${n(blockRange.to)}`} · <Link href="/network/pqc-method">Method ↗</Link></dd>
    <dt>History</dt><dd>{data.history.length ? <ul style={{ margin: 0, paddingLeft: 14 }}>{data.history.map(h => <li key={h.checkedAt}>{h.checkedAt.slice(0, 16).replace('T', ' ')} UTC · {h.badge}{h.blockTo != null && ` · block ${n(h.blockTo)}`}</li>)}</ul> : 'no earlier checks stored'}</dd>
  </div>;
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
  const pqc = usePqc(chainId);
  const [lens, setLens] = useState<Lens>('all');
  // The panel mounts after the page loaded, so the browser's own #pqc jump has already missed it.
  useEffect(() => { if (data && location.hash === '#pqc') { const el = document.getElementById('pqc'); el?.querySelector('details')?.setAttribute('open', ''); el?.scrollIntoView(); } }, [!!data]);
  const rows = data?.rows ?? [];
  const lenses: [Lens, string][] = [['all', 'All layers'], ['pq', 'Post-quantum'], ['classical', 'Classical'], ['unknown', 'Unknown'], ['mismatch', 'Mismatch']];
  const spec = data ? Object.entries(data.forkSpec).filter(([k]) => !k.endsWith('_SIZE_PQ')) : [];
  return (
    <section id="pqc" className="obs-canvas obs-pq" aria-label="Post-quantum status">
      <details>
      <summary className="obs-canvas-heading" style={{ cursor: 'pointer' }}>
        <div>
          <p>{data ? `POST-QUANTUM STATUS · MEASURED ${data.measuredAt.slice(11, 19)} UTC` : 'POST-QUANTUM STATUS'}</p>
          <h2>Per-layer cryptography. <PqcBadgeView data={pqc} chainId={chainId} /></h2>
          <span>One card, one layer. Measured from the chain, mapped to its NIST standard. <Link href={`/network/pq-progress?net=${chainId}`}>PQ progress across chains ↗</Link></span>
        </div>
        <small className="obs-pq-toggle" aria-hidden="true">Show / hide layers ▾</small>
      </summary>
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
            <p>{r.evidence.source} · {r.evidence.origin}{r.evidence.scope ? ` · scope: ${r.evidence.scope}` : ''}{r.evidence.vantage ? ` · vantage: ${r.evidence.vantage}` : ''}</p>
          </div>;
        })}</div>
        {pqc && <PqcDetails data={pqc} />}
        <div className="obs-legend">{LEGEND.map(([c, text]) => <span key={c}><i className={`obs-status-${c}`} />{text}</span>)}
          <small>{spec.length ? `Fork spec${data.forkSpecSource === 'declared' ? ' (declared)' : ''}: ${spec.map(([k, v]) => `${k}=${v}`).join(' · ')}` : 'No beacon fork spec measured for this chain.'}{data.errors.length ? ` · Errors: ${data.errors.join('; ')}` : ''}</small>
        </div>
        {data.declared && <div className="obs-legend"><small>Declared (not measured): {Object.entries(data.declared).map(([k, v], i) => <span key={k}>{i ? ' · ' : ''}{k}={/^https:\/\//.test(v) ? <a href={v} target="_blank" rel="noopener noreferrer">{v}</a> : v}</span>)}</small></div>}
      </>}
      </details>
    </section>
  );
}
