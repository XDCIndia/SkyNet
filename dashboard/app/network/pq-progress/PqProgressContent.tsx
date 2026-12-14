'use client';

/* eslint-disable jsx-a11y/no-interactive-element-to-noninteractive-role, jsx-a11y/no-redundant-roles --
   explicit table roles keep the table semantics when CSS turns rows into cards on narrow screens. */

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import { NetworkLinks } from '@/components/NetworkLinks';
import DashboardLayout from '@/components/DashboardLayout';
import { fetchJson } from '@/lib/api-client';
import { formatEta } from '@/app/network/upgrades/NetworkUpgradesContent';
import {
  DIMENSIONS, REPO_URL, STAGES, STAGE_RULES, buildPqProgress,
  type ChainProgress, type Milestone, type PqProgress, type Source, type Stage, type StageCell,
} from '@/lib/pq-progress';

const POLL_MS = 60_000;
const n = (v: number) => v.toLocaleString('en-US');
const utc = (iso: string) =>
  `${new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`;
const stageClass = (c: { stage: Stage; rank: number }) =>
  c.rank ? `pqp-s${c.rank}` : c.stage === 'Classical' ? 'pqp-classical' : 'pqp-untracked';
const TIER_TEXT = { mainnet: 'Mainnet', testnet: 'Public testnet', devnet: 'Devnet' } as const;

/** Seven segments; `rank` of them filled. Decorative: the stage name is always next to it. */
function Ladder({ rank }: { rank: number }) {
  return <span className="pqp-ladder" aria-hidden="true">{STAGES.map((s, i) => <i key={s} className={i < rank ? 'on' : undefined} />)}</span>;
}

function SourceLinks({ source }: { source: Source }) {
  if (source.kind === 'none') return <span className="pqp-src">No source</span>;
  return (
    <span className="pqp-src">
      <span>{source.label}</span>
      {source.href && <Link href={source.href}>{source.kind === 'measured' ? 'PQ panel' : 'Fork schedule'} <ArrowUpRight size={12} aria-hidden="true" /></Link>}
      {source.issue != null && <a href={`${REPO_URL}/issues/${source.issue}`} target="_blank" rel="noopener noreferrer">Issue #{source.issue} <ArrowUpRight size={12} aria-hidden="true" /></a>}
    </span>
  );
}

function Cell({ label, cell, minor }: { label: string; cell: StageCell; minor: boolean }) {
  return (
    <td role="cell" data-label={label} className={`pqp-cell ${stageClass(cell)}${minor ? ' is-minor' : ''}`} title={`${label}: ${cell.stage}. ${cell.detail} Source: ${cell.source.label}.`}>
      <Ladder rank={cell.rank} />
      <span className="pqp-stage">{cell.stage}{cell.rank > 0 && <span className="obs-sr">, stage {cell.rank} of {STAGES.length}</span>}</span>
      {cell.stage !== 'Not tracked' && <small>{cell.basis}</small>}
    </td>
  );
}

function when(m: Milestone): { head: string; sub: string } {
  if (m.status === 'upcoming') return { head: utc(m.etaAt!), sub: `${formatEta(m.etaSeconds! * 1000)} · ${n(m.blocksRemaining!)} blocks to go` };
  if (m.status === 'reached') return { head: 'Reached', sub: `Tip is past block ${n(m.block)}` };
  return { head: 'Date not set', sub: `Block ${n(m.block)} · no tip observed` };
}

function MilestoneItem({ m }: { m: Milestone }) {
  const w = when(m);
  return (
    <li className={`is-${m.status}`}>
      <div className="pqp-when"><strong>{w.head}</strong><span>{w.sub}</span></div>
      <div className="pqp-what">
        <p><span className="pqp-tag">{m.type}</span>{m.pq && <span className="pqp-tag is-pq">Post-quantum</span>}<Link href={`/network/pq-progress?net=${m.chainId}`}>{m.chainLabel}</Link></p>
        <h3>{m.title} <small>block {n(m.block)}</small></h3>
        {m.description && <p>{m.description}</p>}
      </div>
      <SourceLinks source={m.source} />
    </li>
  );
}

type Lens = 'all' | 'evidence' | 'measured' | 'untracked';
const LENSES: [Lens, string, (c: ChainProgress) => boolean][] = [
  ['all', 'All chains', () => true],
  ['evidence', 'With evidence', (c) => c.hasEvidence],
  ['measured', 'Measured live', (c) => Object.values(c.cells).some((x) => x.source.kind === 'measured')],
  ['untracked', 'Not tracked', (c) => !c.hasEvidence],
];

export default function PqProgressContent({ focusChainId }: { focusChainId?: number }) {
  // Schedules, declarations and issues need no server data; tips and measurements arrive with the fetch.
  const fallback = useMemo(() => buildPqProgress({ now: new Date(0) }), []);
  const [live, setLive] = useState<PqProgress | null>(null);
  const [failed, setFailed] = useState(false);
  const [lens, setLens] = useState<Lens>('all');
  const [open, setOpen] = useState<number[]>(focusChainId ? [focusChainId] : []);

  useEffect(() => {
    let cancelled = false;
    const poll = () => {
      fetchJson<{ success?: boolean; data?: PqProgress }>('/api/v1/chain/pq-progress')
        .then((j) => { if (!cancelled && j?.success && j.data) { setLive(j.data); setFailed(false); } })
        .catch(() => { if (!cancelled) setFailed(true); });
    };
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, []);

  const data = live ?? fallback;
  const focus = data.chains.find((c) => c.chainId === focusChainId);
  const rows = [...data.chains.filter((c) => c === focus), ...data.chains.filter((c) => c !== focus && LENSES.find(([k]) => k === lens)![2](c))];
  const ahead = data.milestones.filter((m) => m.status !== 'reached');
  const reached = data.milestones.filter((m) => m.status === 'reached');
  const toggle = (id: number) => setOpen((o) => (o.includes(id) ? o.filter((x) => x !== id) : [...o, id]));
  const state = live
    ? `Checked ${utc(live.checkedAt)}`
    : failed ? 'Live data unavailable' : 'Loading live data';

  return (
    <DashboardLayout>
      <div className="xdc-observatory pqp">
        <header className="pqp-head">
          <div>
            <p>POST-QUANTUM READINESS</p>
            <h1>PQ progress</h1>
            <span>Where each chain on SkyNet stands on post-quantum cryptography. Every stage comes from a measurement, a fork schedule, a declaration or an issue. Where SkyNet has none, the cell says Not tracked.</span>
          </div>
          <p className={`pqp-state${live ? ' is-live' : ''}`} role="status"><i aria-hidden="true" />{state}</p>
        </header>

        <p className="obs-network-kind"><Link href="/network/pq-signatures">PQ signature networks 5052 to 5059 and 5061, side by side <ArrowUpRight size={12} aria-hidden="true" /></Link></p>

        {!live && (
          <p className="pqp-note" role="status">
            {failed ? 'Live chain tips and measurements could not be loaded.' : 'Loading live chain tips and measurements.'} Stages below use fork schedules, declarations and issues only, so dates are not set and nothing is marked as measured.
          </p>
        )}
        {live && live.errors.length > 0 && <p className="pqp-note" role="status">Partial live data: {live.errors.join(' · ')}.</p>}
        {focus && (
          <p className="obs-network-kind">
            Highlighting {focus.label} · Chain {focus.chainId}
            <NetworkLinks chainId={focus.chainId} omit={['pq']} />
            <Link href="/network/pq-progress">Clear highlight</Link>
          </p>
        )}

        <section className="obs-canvas pqp-levels" aria-labelledby="pqp-levels-title">
          <div className="obs-canvas-heading">
            <div>
              <p>TWO LEVELS · {data.chains.length} CHAINS</p>
              <h2 id="pqp-levels-title">Accounts and consensus move separately.</h2>
              <span>A chain is post-quantum when both are. Each chain is placed on both ladders, from evidence only.</span>
            </div>
          </div>
          {data.levels.map((l) => {
            const ladder = l.buckets.filter((b) => b.stage !== 'Classical' && b.stage !== 'Not tracked');
            const off = l.buckets.filter((b) => b.stage === 'Classical' || b.stage === 'Not tracked');
            const staged = ladder.reduce((s, b) => s + b.chains.length, 0);
            return (
              <div className="pqp-level" key={l.key}>
                <div className="pqp-level-meta">
                  <h3>{l.label}</h3>
                  <p>Done when: {l.done}</p>
                  <strong>{l.fullyPq}<small>of {l.total} chains fully post-quantum at this level</small></strong>
                  <span>{staged} on the ladder, {l.measuredPq} of them measured live.</span>
                </div>
                <div className="pqp-level-body">
                  <ol className="pqp-rail" aria-label={`${l.label}: chains per stage`}>
                    {ladder.map((b, i) => (
                      <li key={b.stage} className={`pqp-s${i + 1}${b.chains.length ? '' : ' is-empty'}`}>
                        <div><Ladder rank={i + 1} /><span>{b.stage}</span><b>{b.chains.length}</b></div>
                        {b.chains.length
                          ? <ul>{b.chains.map((c) => <li key={c.chainId}><Link href={`/network/pq-progress?net=${c.chainId}`}>{c.label}</Link></li>)}</ul>
                          : <em>None</em>}
                      </li>
                    ))}
                  </ol>
                  {off.filter((b) => b.chains.length).map((b) => (
                    <div key={b.stage} className={`pqp-off ${stageClass({ stage: b.stage, rank: 0 })}`}>
                      <span><Ladder rank={0} />{b.stage === 'Classical' ? 'Classical, measured' : 'Not tracked'}<b>{b.chains.length}</b></span>
                      <ul>{b.chains.map((c) => <li key={c.chainId}><Link href={`/network/pq-progress?net=${c.chainId}`}>{c.label}</Link></li>)}</ul>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </section>

        <section className="obs-canvas pqp-progress" aria-labelledby="pqp-progress-title">
          <div className="obs-canvas-heading">
            <div>
              <p>CHAIN PROGRESS · {state.toUpperCase()}</p>
              <h2 id="pqp-progress-title">One row per chain. One stage per cell.</h2>
              <span>More filled segments means further along. Open a row to read the evidence and source behind each cell.</span>
            </div>
          </div>
          <div className="obs-lenses" aria-label="Filter chains">
            {LENSES.map(([key, text, test]) => (
              <button key={key} aria-pressed={lens === key} onClick={() => setLens(key)}>{text}<span>{data.chains.filter(test).length}</span></button>
            ))}
          </div>
          <div className="pqp-table-wrap">
            <table role="table">
              <caption className="obs-sr">Post-quantum stage per chain and dimension. Stages run from Research (1) to Already PQ (7).</caption>
              <colgroup><col className="pqp-col-chain" /><col span={2} className="pqp-col-level" /><col span={6} /><col className="pqp-col-next" /><col className="pqp-col-toggle" /></colgroup>
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader" scope="col">Chain</th>
                  {DIMENSIONS.map((d) => <th role="columnheader" scope="col" key={d.key} className={d.level ? 'is-level' : undefined} title={`Done when: ${d.done}`}>{d.label}</th>)}
                  <th role="columnheader" scope="col">Next milestone</th>
                  <th role="columnheader" scope="col"><span className="obs-sr">Evidence</span></th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {rows.map((c) => {
                  const isOpen = open.includes(c.chainId);
                  const tracked = DIMENSIONS.filter((d) => d.level || c.cells[d.key].stage !== 'Not tracked');
                  const rest = DIMENSIONS.filter((d) => !tracked.includes(d));
                  return (
                    <React.Fragment key={c.chainId}>
                      <tr role="row" className={`${c === focus ? 'is-focus ' : ''}${isOpen ? 'is-open ' : ''}${c.hasEvidence ? '' : 'is-bare'}`}>
                        <th role="rowheader" scope="row">
                          <Link href={`/?net=${c.chainId}`}>{c.label}</Link>
                          <small>Chain {c.chainId} · {TIER_TEXT[c.tier]}{c.tip !== null ? ` · tip ${n(c.tip)}` : ''}</small>
                        </th>
                        {DIMENSIONS.map((d) => <Cell key={d.key} label={d.label} cell={c.cells[d.key]} minor={!d.level} />)}
                        {rest.length > 0 && <td role="cell" className="pqp-rest" data-label="Not tracked">{c.hasEvidence ? rest.map((d) => d.label).join(' · ') : `All ${DIMENSIONS.length} dimensions`}</td>}
                        <td role="cell" data-label="Next milestone" className={`pqp-next${c.next ? '' : ' is-none'}`}>
                          {c.next
                            ? <><span>{c.next.title}</span><small>{c.next.status === 'upcoming' ? `${formatEta(c.next.etaSeconds! * 1000)} · block ${n(c.next.block)}` : `Block ${n(c.next.block)} · date not set`}</small></>
                            : <small>None on record</small>}
                        </td>
                        <td role="cell" className="pqp-toggle">
                          <button aria-label={`Evidence for ${c.label}`} title="Evidence and sources" aria-expanded={isOpen} aria-controls={`pqp-ev-${c.chainId}`} onClick={() => toggle(c.chainId)}>
                            <span>Evidence</span><ChevronDown size={14} aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr role="row" className="pqp-evidence" id={`pqp-ev-${c.chainId}`}>
                          <td role="cell" colSpan={DIMENSIONS.length + 3}>
                            <dl>
                              {tracked.map((d) => {
                                const x = c.cells[d.key];
                                return (
                                  <div key={d.key} className={stageClass(x)}>
                                    <dt>{d.label}<span><Ladder rank={x.rank} />{x.stage}</span></dt>
                                    <dd>{x.detail}<SourceLinks source={x.source} /></dd>
                                  </div>
                                );
                              })}
                              {rest.length > 0 && (
                                <div className="pqp-untracked">
                                  <dt>{rest.map((d) => d.label).join(', ')}<span><Ladder rank={0} />Not tracked</span></dt>
                                  <dd>{[...new Set(rest.map((d) => c.cells[d.key].detail))].join(' ')}</dd>
                                </div>
                              )}
                            </dl>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
            {!rows.length && <p className="pqp-empty">No chain matches this filter.</p>}
          </div>
          <div className="obs-legend pqp-legend">
            <details>
              <summary>Stage key and how SkyNet assigns each stage</summary>
              <dl>
                {STAGES.map((s, i) => <div key={s} className={`pqp-s${i + 1}`}><dt><Ladder rank={i + 1} />{i + 1}. {s}</dt><dd>{STAGE_RULES[s]}</dd></div>)}
                <div className="pqp-classical"><dt><Ladder rank={0} />Classical</dt><dd>{STAGE_RULES.Classical}</dd></div>
                <div className="pqp-untracked"><dt><Ladder rank={0} />Not tracked</dt><dd>{STAGE_RULES['Not tracked']}</dd></div>
              </dl>
            </details>
          </div>
        </section>

        <section className="obs-panel pqp-milestones" aria-labelledby="pqp-milestones-title">
          <header>
            <div><p>FEATURED CHAIN MILESTONES</p><h2 id="pqp-milestones-title">What activates next</h2></div>
            <Link href="/network/upgrades">Full fork schedules <ArrowUpRight size={14} aria-hidden="true" /></Link>
          </header>
          {ahead.length
            ? <ol>{ahead.map((m) => <MilestoneItem key={`${m.chainId}:${m.block}:${m.title}`} m={m} />)}</ol>
            : <p className="pqp-empty">No upcoming activation on record for any SkyNet chain.</p>}
          {reached.length > 0 && (
            <details>
              <summary>Reached <span>{reached.length}</span></summary>
              <ol>{reached.map((m) => <MilestoneItem key={`${m.chainId}:${m.block}:${m.title}`} m={m} />)}</ol>
            </details>
          )}
          <footer>
            Dates are estimates: blocks remaining × the chain&apos;s observed block period (2 s when SkyNet has not measured it). A milestone with no observed tip has no date. Post-quantum items come from fork schedules, PQ declarations and issues in this repository; other items are the next fork on a chain&apos;s own schedule.
          </footer>
        </section>
      </div>
    </DashboardLayout>
  );
}
