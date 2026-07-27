'use client';

import type { WarRoomQc, WarRoomValidator } from '@/services/consensus-war-room';
import { truncateAddress } from '@/lib/ui-utils';

interface QcVoteMatrixProps {
  qc: WarRoomQc;
  validators: WarRoomValidator[];
}

export default function QcVoteMatrix({ qc, validators }: QcVoteMatrixProps) {
  const blocks = [...qc.recentBlocks].sort((a, b) => a.blockNumber - b.blockNumber);

  if (blocks.length === 0) {
    return (
      <p className="text-sm text-[var(--text-secondary)] p-4">
        No per-block QC signature data recorded yet. The matrix appears once the consensus
        collector starts writing <code>qc_metrics.validators_signed</code>.
      </p>
    );
  }

  // Validators shown as rows: prefer readiness list; fall back to signed set union
  const rows =
    validators.length > 0
      ? validators.map((v) => v.address)
      : Array.from(new Set(blocks.flatMap((b) => b.validatorsSigned))).slice(0, 15);

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr>
            <th className="text-left py-2 pr-3 text-[var(--text-secondary)] font-medium">Validator</th>
            {blocks.map((b) => (
              <th key={b.blockNumber} className="px-1 py-2 text-center font-mono-nums text-[var(--text-secondary)]" title={`Block ${b.blockNumber}`}>
                {String(b.blockNumber).slice(-3)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((addr) => (
            <tr key={addr} className="border-t border-white/5">
              <td className="py-1.5 pr-3 font-mono text-[var(--text-secondary)]">
                {truncateAddress(addr, 8, 4)}
              </td>
              {blocks.map((b) => {
                const signed = b.validatorsSigned.includes(addr);
                return (
                  <td key={b.blockNumber} className="px-1 py-1.5 text-center">
                    <span
                      className={`inline-block w-3.5 h-3.5 rounded-xl ${
                        signed ? 'bg-emerald-400' : 'bg-red-500/60'
                      }`}
                      title={signed ? 'signed' : 'missing'}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex gap-4 mt-3 text-xs text-[var(--text-secondary)]">
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-xl bg-emerald-400 inline-block" /> signed
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-xl bg-red-500/60 inline-block" /> missing
        </span>
      </div>
    </div>
  );
}
