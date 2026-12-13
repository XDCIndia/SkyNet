'use client';

import React, { useEffect, useState } from 'react';
import { Boxes } from 'lucide-react';
import { NetworkLinks } from '@/components/NetworkLinks';
import DashboardLayout from '@/components/DashboardLayout';
import { LineChart } from '@/components/charts/LineChart';
import { fetchJson } from '@/lib/api-client';
import { ICON_CARD } from '@/lib/design-tokens';
import { chainLabel } from '@/lib/chains';
import { decodeExtraData, fmtKiB, gasPct } from '@/lib/block-view';
import { describeV2ExtraData } from '@/lib/qc-extra-data';

interface BlockRow {
  number: number;
  hash: string;
  timestamp: string | null;
  miner: string | null;
  txCount: number | null;
  gasUsed: string | null;
  gasLimit: string | null;
  blobCount: number | null;
  extraData: string | null;
  slot: number | null;
  elSizeBytes: number | null;
  clSizeBytes: number | null;
  extraDataBytes?: number | null;
  /** Server-side decode of XDPoS V2 extraData (the extraData field is only a 33-byte preview). */
  extraDecoded?: string | null;
  qc?: { certifies: number; signatures: number; sigBytes: number | null; kind: 'ecdsa' | 'hybrid' | 'mixed' | 'unknown' } | null;
}

interface BlocksData {
  storageReady: boolean;
  beaconConfigured: boolean;
  blocks: BlockRow[];
}

const POLL_MS = 10_000;
const TABLE_ROWS = 50;

const NA = (title: string) => <span title={title} className="text-[var(--text-muted)]">—</span>;

export default function BlocksContent({ initialChainId }: { initialChainId: number }) {
  const chainId = initialChainId;
  const [data, setData] = useState<BlocksData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const poll = () =>
      fetchJson<{ success?: boolean; data?: BlocksData }>(`/api/v1/chain/blocks?chainId=${chainId}&limit=500`)
        .then((json) => {
          if (cancelled) return;
          if (json?.success && json.data) { setData(json.data); setError(null); }
          else setError('Could not load blocks');
        })
        .catch(() => { if (!cancelled) setError('Could not load blocks'); });
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [chainId]);

  const blocks = data?.blocks ?? [];
  const oldestFirst = [...blocks].reverse();
  const elSeries = oldestFirst.filter((b) => b.elSizeBytes !== null);
  const clSeries = oldestFirst.filter((b) => b.clSizeBytes !== null);
  const clTip = data?.beaconConfigured ? 'not measured' : 'no beacon API configured';

  return (
    <DashboardLayout>
      <div className="mb-6">
        <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-3">
          <Boxes className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          Blocks · {chainLabel(chainId)}
        </h1>
        <p className="text-sm text-[var(--text-muted)] mt-1">
          EL size is the execution block. CL size is the SSZ-encoded signed beacon block (Dora&apos;s Block Size).
        </p>
        <div className="mt-3"><NetworkLinks chainId={chainId} omit={['blocks']} /></div>
      </div>

      {error && <p className="text-sm text-[var(--warning)] mb-4">{error}</p>}
      {data && !data.storageReady && (
        <p className="text-sm text-[var(--warning)] mb-4">Block storage is not ready (migration 304 pending).</p>
      )}

      <div className="grid gap-4 md:grid-cols-2 mb-6">
        <div className="bg-[var(--bg-card)] rounded-xl p-4">
          <LineChart
            data={elSeries.map((b) => b.elSizeBytes! / 1024)}
            title={`EL block size, last ${elSeries.length} blocks`}
            unit=" KiB"
            width={520}
            height={180}
            color="var(--accent-blue)"
          />
        </div>
        <div className="bg-[var(--bg-card)] rounded-xl p-4">
          {clSeries.length > 0 ? (
            <LineChart
              data={clSeries.map((b) => b.clSizeBytes! / 1024)}
              title={`CL block size, last ${clSeries.length} blocks`}
              unit=" KiB"
              width={520}
              height={180}
              color="var(--warning)"
            />
          ) : (
            <p className="text-sm text-[var(--text-muted)]">CL block size: {clTip}.</p>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
        <table className="w-full text-left text-xs">
          <thead className="bg-[var(--bg-card)] text-[var(--text-tertiary)]">
            <tr>
              {['Number', 'Slot', 'Time', 'Miner', 'Txs / Blobs', 'Gas Usage', 'Gas Limit', 'EL size', 'CL size', 'QC (certifies parent)', 'Extra Data'].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {blocks.slice(0, TABLE_ROWS).map((b) => {
              const extra = decodeExtraData(b.extraData) ?? b.extraDecoded ?? describeV2ExtraData(b.extraData);
              const pct = gasPct(b.gasUsed, b.gasLimit);
              return (
                <tr key={b.number} className="border-t border-[var(--border-subtle)]">
                  <td className="px-3 py-2 font-mono">{b.number.toLocaleString()}</td>
                  <td className="px-3 py-2 font-mono">{b.slot !== null ? b.slot.toLocaleString() : NA('not measured')}</td>
                  <td className="px-3 py-2">{b.timestamp ? new Date(b.timestamp).toLocaleTimeString() : '—'}</td>
                  <td className="px-3 py-2 font-mono" title={b.miner ?? undefined}>
                    {b.miner ? `${b.miner.slice(0, 8)}…${b.miner.slice(-4)}` : '—'}
                  </td>
                  <td className="px-3 py-2">
                    {b.txCount ?? '—'} / {b.blobCount ?? NA('not measured')}
                  </td>
                  <td className="px-3 py-2">{pct ?? '—'}</td>
                  <td className="px-3 py-2 font-mono">{b.gasLimit ? Number(b.gasLimit).toLocaleString() : NA('not measured')}</td>
                  <td className="px-3 py-2">{b.elSizeBytes !== null ? fmtKiB(b.elSizeBytes) : NA('not measured')}</td>
                  <td className="px-3 py-2">{b.clSizeBytes !== null ? fmtKiB(b.clSizeBytes) : NA(clTip)}</td>
                  <td className="px-3 py-2" title={b.qc ? `QC for block ${b.qc.certifies.toLocaleString()}` : undefined}>
                    {b.qc
                      ? `${b.qc.signatures} × ${b.qc.sigBytes?.toLocaleString() ?? '?'} B ${b.qc.kind === 'hybrid' ? 'hybrid (ECDSA + ML-DSA-65)' : b.qc.kind === 'ecdsa' ? 'ECDSA' : b.qc.kind}`
                      : NA('no XDPoS V2 QC in extraData')}
                  </td>
                  <td className="px-3 py-2 font-mono" title={b.extraData ?? undefined}>
                    {extra ?? (b.extraData && b.extraData !== '0x' ? `${b.extraData.slice(0, 12)}…` : NA('not measured'))}
                  </td>
                </tr>
              );
            })}
            {data && blocks.length === 0 && (
              <tr><td colSpan={11} className="px-3 py-6 text-center text-[var(--text-muted)]">No indexed blocks for this chain yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </DashboardLayout>
  );
}
