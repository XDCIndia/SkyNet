'use client';

import type { ConcentrationReport } from '@/lib/decentralization';

/**
 * Shared horizontal-bar list for concentration reports (geo, ASN, provider,
 * stake). Extracted from the decentralization page so the hosting/ASN
 * concentration panel (issue #644) renders the same visual language.
 */
export default function ConcentrationBars({
  report,
  limit = 8,
}: {
  report: ConcentrationReport;
  limit?: number;
}) {
  const entries = report.entries.slice(0, limit);
  if (entries.length === 0) {
    return <p className="text-sm text-[var(--text-muted)]">No data reported yet.</p>;
  }
  return (
    <ul className="space-y-2">
      {entries.map(e => (
        <li key={e.key}>
          <div className="flex items-center gap-2 text-sm">
            <span className="w-28 truncate text-[var(--text-primary)]" title={e.key}>{e.key}</span>
            <span className="flex-1 h-2 rounded-full bg-[var(--bg-hover)] overflow-hidden">
              <span
                className="block h-full rounded-full bg-[var(--accent-blue)]"
                style={{ width: `${Math.max(2, e.share * 100)}%` }}
              />
            </span>
            <span className="w-28 text-right text-xs tabular-nums text-[var(--text-secondary)]">
              {e.count} · {(e.share * 100).toFixed(1)}%
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
