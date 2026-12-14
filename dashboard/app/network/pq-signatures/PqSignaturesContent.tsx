'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { fetchJson } from '@/lib/api-client';
import {
  BLOCKS_PER_DAY, MEASURED_AT, PQ_SIGNATURE_ROWS, SIGNERS, measuredRow, projectRow,
} from '@/lib/pq-signatures';

const POLL_MS = 60_000;
const n = (v: number) => v.toLocaleString('en-US');
const LIVE = 'https://live.xone.sh';
const COMPARE = `${LIVE}/5052/compare`;

interface Live { head: number | null; up: number; total: number }
interface NodesResponse { nodes?: { latest_block?: number | string | null; status?: string }[] }

async function loadChain(id: number): Promise<Live> {
  const j = await fetchJson<NodesResponse>(`/api/v1/nodes?chainId=${id}&limit=200`);
  const nodes = j?.nodes ?? [];
  const heads = nodes.map((x) => Number(x.latest_block)).filter((x) => Number.isFinite(x) && x > 0);
  return { head: heads.length ? Math.max(...heads) : null, up: nodes.filter((x) => x.status === 'active').length, total: nodes.length };
}

export default function PqSignaturesContent() {
  const [live, setLive] = useState<Record<number, Live>>({});
  const [failed, setFailed] = useState(false);
  const [checked, setChecked] = useState<Date | null>(null);

  useEffect(() => {
    let cancelled = false;
    const ids = PQ_SIGNATURE_ROWS.flatMap((r) => (r.id ? [r.id] : []));
    const poll = () => {
      Promise.allSettled(ids.map(loadChain)).then((res) => {
        if (cancelled) return;
        const next: Record<number, Live> = {};
        res.forEach((r, i) => { if (r.status === 'fulfilled') next[ids[i]!] = r.value; });
        setLive(next); setFailed(Object.keys(next).length === 0); setChecked(new Date());
      });
    };
    poll();
    const t = setInterval(poll, POLL_MS);
    return () => { cancelled = true; clearInterval(t); };
  }, []);

  const state = checked ? (failed ? 'Live node data unavailable' : `Checked ${checked.toISOString().slice(11, 16)} UTC`) : 'Loading live data';

  return (
    <DashboardLayout>
      <div className="xdc-observatory pqp pqs">
        <header className="pqp-head">
          <div>
            <p>POST-QUANTUM SIGNATURES</p>
            <h1>PQ signature networks</h1>
            <span>One XDPoS devnet per signature scheme, chains 5052 to 5059 and 5061, against classical ECDSA. Sizes and storage are shown at {SIGNERS} validators, the production committee. Head and nodes are live from SkyNet&apos;s own node reports.</span>
          </div>
          <p className={`pqp-state${checked && !failed ? ' is-live' : ''}`} role="status"><i aria-hidden="true" />{state}</p>
        </header>
        <p className="obs-network-kind">
          <Link href="/network/pq-progress">PQ progress across chains <ArrowUpRight size={12} aria-hidden="true" /></Link>
          {' · '}<a href={COMPARE} target="_blank" rel="noopener noreferrer">Live compare dashboard <ArrowUpRight size={12} aria-hidden="true" /></a>
        </p>

        <section className="obs-canvas pqp-progress" aria-labelledby="pqs-title">
          <div className="obs-canvas-heading">
            <div>
              <p>{PQ_SIGNATURE_ROWS.length - 1} NETWORKS + ECDSA BASELINE</p>
              <h2 id="pqs-title">Scheme, size and storage cost per network</h2>
              <span>Projected columns are arithmetic at {SIGNERS} validators. The measured column is a sample on the 4 validators each network runs today.</span>
            </div>
          </div>
          <div className="pqp-table-wrap">
            <table role="table" className="pqs-table">
              <caption className="obs-sr">Signature scheme, sizes and storage cost per PQ signature network, with live head and node count.</caption>
              <thead>
                <tr>
                  <th scope="col">Network / scheme</th><th scope="col">Signs</th><th scope="col">Active from</th>
                  <th scope="col">Signature / public key (B)</th><th scope="col">QC / header extra at {SIGNERS}</th>
                  <th scope="col">Projected storage at {SIGNERS}: per day · per year</th>
                  <th scope="col">Measured on 4 validators</th><th scope="col">Live head</th><th scope="col">Nodes up</th><th scope="col">Links</th>
                </tr>
              </thead>
              <tbody>
                {PQ_SIGNATURE_ROWS.map((r) => {
                  const p = projectRow(r), m = measuredRow(r), l = r.id ? live[r.id] : undefined;
                  return (
                    <tr key={r.name} className={r.id ? undefined : 'is-base'}>
                      <th scope="row">
                        <b>{r.id ? `${r.id} ${r.name}` : r.name}</b>{r.scheme}<small>{r.standard}</small>
                      </th>
                      <td>{r.signs}</td>
                      <td>{r.activeFrom}</td>
                      <td>{r.sigBytes}</td>
                      <td className="is-num">{p.now.qc}{p.after && <small>{p.after.qc} from {r.itemAfter!.from}</small>}</td>
                      <td className="is-num">
                        {p.now.day}/day · {p.now.year}/year
                        {p.after && <small>from {r.itemAfter!.from}: {p.after.day}/day · {p.after.year}/year</small>}
                      </td>
                      <td className="is-num">
                        {m ? <>{n(m.avg)} B/block<small>{m.day}/day · {m.year}/year</small>{r.measured!.note && <small>{r.measured!.note}</small>}</> : 'n/a'}
                      </td>
                      <td className="is-num">{r.id ? (l?.head != null ? n(l.head) : checked ? 'No data' : '…') : 'n/a'}</td>
                      <td className="is-num">{r.id ? (l ? `${l.up} of ${l.total}` : checked ? 'No data' : '…') : 'n/a'}</td>
                      <td>{r.id
                        ? <span className="pqs-links"><Link href={`/?net=${r.id}`}>SkyNet chain</Link><a href={`${LIVE}/${r.id}`} target="_blank" rel="noopener noreferrer">live.xone.sh/{r.id}</a><a href={COMPARE} target="_blank" rel="noopener noreferrer">Compare</a></span>
                        : <span className="pqs-tag">Baseline</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="pqs-basis">
            Projected: QC bytes = {SIGNERS} signers × (signature + 65 B ECDSA half + 3 B RLP prefix) + 100 B overhead, times {n(BLOCKS_PER_DAY)} blocks per day (2 s blocks), empty blocks, one copy, no compression (docs/pq/qc-size-decision.md in xOneRS). It is the consensus overhead floor, not total chain growth.
            Measured: average block size over the last hour from eth_getBlockByNumber on one node per network, sampled {MEASURED_AT} on 4 validators, times 86,400 ÷ the block time measured in the same window. The live compare dashboard keeps this sample current.
          </p>
        </section>
      </div>
    </DashboardLayout>
  );
}
