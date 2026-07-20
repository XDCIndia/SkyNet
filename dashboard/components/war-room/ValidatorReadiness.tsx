'use client';

import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import type { WarRoomReadiness } from '@/services/consensus-war-room';
import { truncateAddress } from '@/lib/ui-utils';
import { GRADE_COLORS, scoreGrade } from '@/lib/score-grades';

const STATUS_STYLES: Record<string, string> = {
  active: 'text-emerald-400 bg-emerald-500/10',
  standby: 'text-amber-400 bg-amber-500/10',
  penalized: 'text-red-400 bg-red-500/10',
  unknown: 'text-gray-400 bg-gray-500/10',
};

export default function ValidatorReadiness({ readiness }: { readiness: WarRoomReadiness }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-4 gap-3 text-center">
        <div className="p-3 rounded-xl bg-white/5">
          <div className="text-2xl font-medium font-mono-nums">{readiness.total}</div>
          <div className="text-xs text-[var(--text-secondary)]">Total</div>
        </div>
        <div className="p-3 rounded-xl bg-emerald-500/10">
          <div className="text-2xl font-medium font-mono-nums text-emerald-400">{readiness.active}</div>
          <div className="text-xs text-[var(--text-secondary)]">Active</div>
        </div>
        <div className="p-3 rounded-xl bg-amber-500/10">
          <div className="text-2xl font-medium font-mono-nums text-amber-400">{readiness.standby}</div>
          <div className="text-xs text-[var(--text-secondary)]">Standby</div>
        </div>
        <div className="p-3 rounded-xl bg-red-500/10">
          <div className="text-2xl font-medium font-mono-nums text-red-400">{readiness.penalized}</div>
          <div className="text-xs text-[var(--text-secondary)]">Penalized</div>
        </div>
      </div>

      <div>
        <div className="flex justify-between text-xs text-[var(--text-secondary)] mb-1">
          <span>Epoch readiness</span>
          <span className="font-mono-nums">{readiness.readinessPercent}%</span>
        </div>
        <div className="h-2 rounded-full bg-white/5 overflow-hidden">
          <div
            className="h-full rounded-full bg-emerald-400 transition-all"
            style={{ width: `${readiness.readinessPercent}%` }}
          />
        </div>
      </div>

      {readiness.topValidators.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-xs text-[var(--text-secondary)] uppercase tracking-wide">
            Top validators this epoch
          </div>
          {readiness.topValidators.map((v) => {
            const grade = scoreGrade(v.overallScore);
            return (
              <Link
                key={v.address}
                href={v.scorecardUrl}
                className="flex items-center gap-3 p-2.5 rounded-xl bg-white/[0.03] hover:bg-white/[0.07] transition-colors group"
              >
                <span
                  className="w-8 h-8 rounded-xl flex items-center justify-center text-sm font-medium shrink-0"
                  style={{ color: GRADE_COLORS[grade], backgroundColor: `${GRADE_COLORS[grade]}1a` }}
                >
                  {grade}
                </span>
                <span className="font-mono text-sm flex-1 truncate">{truncateAddress(v.xdcAddress, 10, 6)}</span>
                <span className={`px-2 py-0.5 rounded-xl text-xs font-medium ${STATUS_STYLES[v.status] || STATUS_STYLES.unknown}`}>
                  {v.status}
                </span>
                <span className="text-xs font-mono-nums text-[var(--text-secondary)] w-12 text-right">
                  {v.overallScore}
                </span>
                <ExternalLink className="w-3.5 h-3.5 text-[var(--text-secondary)] opacity-0 group-hover:opacity-100 transition-opacity" />
              </Link>
            );
          })}
        </div>
      ) : (
        <p className="text-sm text-[var(--text-secondary)]">
          No validator performance data for the current epoch yet.
        </p>
      )}
    </div>
  );
}
