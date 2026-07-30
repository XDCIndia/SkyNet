/**
 * Regression guard for the #83 card-unification sweep.
 *
 * These exact class strings previously mixed the shared `card-xdc` class
 * with raw `bg-[var(--bg-card)] border-[var(--border-card)] rounded-xl`
 * utility strings on genuine standalone panel/card containers. They were
 * converted to `card-xdc` so the card treatment (background, border,
 * radius, padding, shadow, hover state) stays defined in one place
 * (app/globals.css).
 *
 * This intentionally checks exact literal strings rather than a file-wide
 * "no raw pair anywhere" regex: several of these files still legitimately
 * contain the raw `--bg-card`/`--border-card` pair elsewhere (table
 * wrappers with a flush header, section-with-header cards, dropdowns) that
 * were deliberately NOT converted in this sweep because `card-xdc`'s forced
 * 20px padding would double up against an inner header's own padding and
 * change layout density. Those are out of scope here — see #83 PR body.
 *
 * This test only pins the specific instances that WERE converted, so they
 * cannot silently regress back to the raw pair in a future edit.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../..');

// One entry per class string that was converted to `card-xdc` in the #83
// card-unification sweep. `before` is the exact raw string that must no
// longer appear; `after` is a snippet of the replacement that must appear.
const CONVERSIONS: Array<{ file: string; before: string; after: string }> = [
  {
    file: 'app/clients/diversity/DiversityPageContent.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-6 text-center space-y-3',
    after: 'card-xdc text-center space-y-3',
  },
  {
    file: 'app/clients/diversity/DiversityPageContent.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'app/clients/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'app/clients/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-6 text-center text-sm text-[var(--text-tertiary)]',
    after: 'card-xdc text-center text-sm text-[var(--text-tertiary)]',
  },
  {
    file: 'app/localnet/LocalnetContent.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl py-8',
    after: 'card-xdc !py-8',
  },
  {
    file: 'app/localnet/LocalnetContent.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-6 sm:p-8',
    after: 'card-xdc',
  },
  {
    file: 'app/network/decentralization/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'app/node-scanner/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl flex flex-col items-center justify-center py-20 gap-3 text-[var(--text-tertiary)]',
    after: 'card-xdc !py-20 flex flex-col items-center justify-center gap-3 text-[var(--text-tertiary)]',
  },
  {
    file: 'app/node-scanner/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-3 text-center',
    after: 'card-xdc text-center',
  },
  {
    file: 'app/node-scanner/page.tsx',
    before: 'text-xs text-[var(--text-tertiary)] bg-[var(--bg-card)] border border-[var(--border-subtle)] rounded-xl p-3',
    after: 'card-xdc text-xs text-[var(--text-tertiary)]',
  },
  {
    file: 'app/security/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-subtle)] rounded-xl p-3 text-center',
    after: 'card-xdc text-center',
  },
  {
    file: 'app/security/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl flex flex-col items-center justify-center py-20 gap-4 text-[var(--text-tertiary)]',
    after: 'card-xdc !py-20 flex flex-col items-center justify-center gap-4 text-[var(--text-tertiary)]',
  },
  {
    file: 'app/security/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-3 text-center">\n              <div className={`flex items-center justify-center gap-1',
    after: 'card-xdc text-center">\n              <div className={`flex items-center justify-center gap-1',
  },
  {
    file: 'app/share/[token]/page.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-8 max-w-md text-center space-y-3',
    after: 'card-xdc max-w-md text-center space-y-3',
  },
  {
    file: 'app/snapshots/page.tsx',
    before: 'rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] p-5 space-y-4',
    after: 'card-xdc space-y-4',
  },
  {
    file: 'app/snapshots/page.tsx',
    before: 'rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] px-5 py-4 space-y-3',
    after: 'card-xdc space-y-3',
  },
  {
    file: 'app/stats/StatsPageContent.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-6 space-y-4',
    after: 'card-xdc space-y-4',
  },
  {
    file: 'app/stats/StatsPageContent.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'components/decentralization/HostingConcentrationPanel.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'components/IncidentsPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-6 border border-[var(--border-card)]',
    after: 'card-xdc',
  },
  {
    file: 'components/localnet/LocalnetSummaryTiles.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'components/stats/ClientDiversity.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'components/stats/RecentBlocks.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'components/stats/StatsCharts.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },
  {
    file: 'components/stats/StatsSummaryTiles.tsx',
    before: 'bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4',
    after: 'card-xdc',
  },

  // --- #83 remainder sweep (this PR) ---
  // app/nodes/[id]/components/* was reserved for a concurrent agent during
  // #876 and is now available. Every OTHER sibling panel on the per-node
  // page (ConsensusPanel, ChainDataPanel, ComparisonPanel, ContainerPanel,
  // DatabasePanel, P2PProtocolPanel, RPCMatrix, SecurityPanel, ServerStats,
  // SyncPanel, SyncTimeline, StoragePanel, TxPoolPanel) already uses
  // `card-xdc` as its root wrapper — these six were the only stragglers
  // still on the raw borderless `bg-card rounded-xl p-5` pair.
  {
    file: 'app/nodes/[id]/components/ErigonPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5',
    after: 'card-xdc',
  },
  {
    file: 'app/nodes/[id]/components/LogViewerPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5',
    after: 'card-xdc',
  },
  {
    file: 'app/nodes/[id]/components/NethermindPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5',
    after: 'card-xdc',
  },
  {
    file: 'app/nodes/[id]/components/PeerListPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5',
    after: 'card-xdc',
  },
  {
    file: 'app/nodes/[id]/components/SyncProgressPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5">\n        <h2 className="text-base font-medium text-[var(--text-primary)] mb-2">Sync Progress',
    after: 'card-xdc">\n        <h2 className="text-base font-medium text-[var(--text-primary)] mb-2">Sync Progress',
  },
  {
    file: 'app/nodes/[id]/components/SyncProgressPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5">\n      <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Sync Progress',
    after: 'card-xdc">\n      <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Sync Progress',
  },
  {
    file: 'app/nodes/[id]/components/SystemInfoPanel.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5 space-y-5',
    after: 'card-xdc space-y-5',
  },
  // app/fleet/components/TopologyMap.tsx + NodeComparison.tsx: same
  // borderless straggler pattern, confirmed by direct sibling evidence in
  // app/fleet/page.tsx — TopologyMap's own empty-data placeholder (rendered
  // in the same conditional slot) already uses `card-xdc`, and every other
  // section on /fleet (stat tiles, Client Distribution, the card right
  // below Node Comparison) uses `card-xdc`. ComparisonTable.tsx and
  // VersionDistribution.tsx were left untouched — confirmed dead code
  // (not imported anywhere in the app), so no visible behavior to unify.
  {
    file: 'app/fleet/components/TopologyMap.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5',
    after: 'card-xdc',
  },
  {
    file: 'app/fleet/components/NodeComparison.tsx',
    before: 'bg-[var(--bg-card)] rounded-xl p-5',
    after: 'card-xdc',
  },
  // app/alerts/broadcasts/page.tsx: standalone "Compose blast" form card,
  // no flush inner header. Bonus fix: `--border-default` is not a defined
  // CSS variable anywhere in globals.css, so the raw pair here was already
  // silently broken (invalid border-color); card-xdc replaces it with a
  // real, defined border token.
  {
    file: 'app/alerts/broadcasts/page.tsx',
    before: 'rounded-xl border border-[var(--border-default)] bg-[var(--bg-card)] p-4 space-y-3',
    after: 'card-xdc space-y-3',
  },
];

const fileCache = new Map<string, string>();
function readFile(relPath: string): string {
  if (!fileCache.has(relPath)) {
    fileCache.set(relPath, readFileSync(join(ROOT, relPath), 'utf8'));
  }
  return fileCache.get(relPath)!;
}

describe('card-unification guard (#83)', () => {
  for (const { file, before, after } of CONVERSIONS) {
    it(`${file}: "${before.slice(0, 40)}..." stays converted to card-xdc`, () => {
      const contents = readFile(file);
      expect(contents.includes(before)).toBe(false);
      expect(contents.includes(after)).toBe(true);
    });
  }
});
