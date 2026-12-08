'use client';

import { useEffect, useState } from 'react';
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

const STATUS_COLOR = { PQ: '#16a34a', 'PQ – non-standard params': '#ca8a04', Classical: '#d97706', Unknown: '#6b7280' } as const;

export function PqPanel({ chainId }: { chainId: number }) {
  const { data, failed } = usePq(chainId);
  const th: React.CSSProperties = { textAlign: 'left', padding: '4px 10px', fontWeight: 600, fontSize: 11 };
  const td: React.CSSProperties = { padding: '6px 10px', verticalAlign: 'top', fontSize: 12, borderTop: '1px solid var(--border-card)' };
  return (
    <section className="obs-panel" aria-label="Post-quantum status" style={{ margin: '0 0 18px', overflowX: 'auto' }}>
      <header><div><p>POST-QUANTUM STATUS</p><h2>Per-layer cryptography {data && <PqChipView chip={data.chip} />}</h2></div></header>
      {failed && <p className="obs-empty">PQ status unavailable.</p>}
      {!data && !failed && <p className="obs-empty">Measuring…</p>}
      {data && (
        <>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Layer</th><th style={th}>Status</th><th style={th}>Scheme</th><th style={th}>Standard</th><th style={th}>Conformance</th><th style={th}>Evidence</th></tr></thead>
            <tbody>
              {data.rows.map(r => (
                <tr key={r.layer}>
                  <td style={td}>{r.layer.replace(/_/g, ' ')}</td>
                  <td style={{ ...td, color: STATUS_COLOR[r.status], fontWeight: 600 }}>{r.status}</td>
                  <td style={td}>{r.scheme ?? '—'}{r.declared && <small style={{ display: 'block', opacity: .7 }}>declared: {r.declared.label}</small>}</td>
                  <td style={td}>{r.standard ?? '—'}</td>
                  <td style={td}>{r.conformance}</td>
                  <td style={td}>
                    {r.mismatch && <strong role="alert" style={{ color: 'var(--critical)', display: 'block' }}>Mismatch: declared and measured disagree</strong>}
                    {r.evidence.value}
                    <small style={{ display: 'block', opacity: .7 }}>{r.evidence.source} · {r.evidence.origin}{r.evidence.measuredAt ? ` · ${r.evidence.measuredAt.slice(11, 19)} UTC` : ''}</small>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {Object.keys(data.forkSpec).length > 0 && <p style={{ fontSize: 11, opacity: .8, padding: '6px 10px' }}>Fork spec (/eth/v1/config/spec): {Object.entries(data.forkSpec).filter(([k]) => !k.endsWith('_SIZE_PQ')).map(([k, v]) => `${k}=${v}`).join(' · ')}</p>}
          {data.errors.length > 0 && <p style={{ fontSize: 11, color: 'var(--critical)', padding: '0 10px' }}>{data.errors.join('; ')}</p>}
        </>
      )}
    </section>
  );
}
