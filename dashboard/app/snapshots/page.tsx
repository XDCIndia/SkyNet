import { Metadata } from 'next';
import { Database, Download, FileTerminal } from 'lucide-react';
import { getSnapshotRegistry, type SnapshotRegistryEntry } from '@/lib/snapshot-bootstrap';
import { logger } from '@/lib/logger';

/**
 * /snapshots — public snapshot registry page (issue #735).
 *
 * Lists the official XDC snapshot downloads (mainnet + Apothem) with the
 * freshness state recorded by the SnapshotWatchdog (#728), and links each
 * entry to its bootstrap bundle (GET /api/v1/snapshots/bootstrap) — the
 * JSON descriptor and the ready-to-run shell script a node operator uses
 * for fast node setup. Standalone layout (no DashboardLayout): this
 * surface is for the public, not signed-in operators.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Snapshot Registry | XDC SkyNet',
  description: 'Official XDC chain snapshots and bootstrap bundles for fast node setup.',
};

function formatAge(ageSeconds: number | null): string {
  if (ageSeconds === null) return '—';
  const hours = Math.floor(ageSeconds / 3600);
  if (hours >= 48) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${Math.floor((ageSeconds % 3600) / 60)}m`;
  return `${Math.floor(ageSeconds / 60)}m`;
}

function formatSize(sizeBytes: number | null): string {
  if (sizeBytes === null) return '—';
  const gib = sizeBytes / 1e9;
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  return `${(sizeBytes / 1e6).toFixed(0)} MB`;
}

const STATUS_BADGE: Record<string, { label: string; classes: string }> = {
  ok: { label: 'fresh', classes: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500' },
  stale: { label: 'stale', classes: 'border-amber-500/40 bg-amber-500/10 text-amber-500' },
  very_stale: { label: 'very stale', classes: 'border-red-500/40 bg-red-500/10 text-red-500' },
  unreachable: { label: 'unreachable', classes: 'border-red-500/40 bg-red-500/10 text-red-500' },
  unknown: { label: 'no data', classes: 'border-slate-400/40 bg-slate-400/10 text-slate-400' },
};
const DEFAULT_BADGE = STATUS_BADGE.unknown!;

function SnapshotCard({ entry }: { entry: SnapshotRegistryEntry }) {
  const badge = STATUS_BADGE[entry.status] ?? DEFAULT_BADGE;
  return (
    <div className="rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] p-5 space-y-4">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-base font-medium text-[var(--text-primary)] capitalize">
          {entry.network}
        </h2>
        <span
          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.classes}`}
        >
          {badge.label}
        </span>
      </div>

      <div className="flex items-end justify-between gap-4">
        <div>
          <p className="text-2xl font-medium text-[var(--text-primary)]">{formatAge(entry.ageSeconds)}</p>
          <p className="text-xs text-[var(--text-tertiary)]">snapshot age</p>
        </div>
        <div className="text-right">
          <p className="text-base font-medium text-[var(--text-primary)]">{formatSize(entry.sizeBytes)}</p>
          <p className="text-xs text-[var(--text-tertiary)]">download size</p>
        </div>
      </div>

      <p className="text-xs text-[var(--text-tertiary)] break-all">{entry.url}</p>
      <p className="text-xs text-[var(--text-tertiary)]">
        {entry.checkedAt
          ? `Checked ${new Date(entry.checkedAt).toISOString()}`
          : 'Waiting for first watchdog cycle'}
      </p>

      <div className="flex flex-wrap gap-2 pt-1">
        <a
          href={entry.url}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-card)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          Download snapshot
        </a>
        <a
          href={entry.scriptUrl}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-card)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <FileTerminal className="h-3.5 w-3.5" aria-hidden="true" />
          Bootstrap script
        </a>
        <a
          href={entry.bootstrapUrl}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-card)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          Bundle JSON
        </a>
      </div>
    </div>
  );
}

export default async function SnapshotsPage() {
  let registry: Awaited<ReturnType<typeof getSnapshotRegistry>> | null = null;
  try {
    registry = await getSnapshotRegistry();
  } catch (error) {
    // The public surface must never 500 a blank page — same precedent as
    // the status page (#641) and share page (#500).
    logger.error(
      'snapshot_registry_payload_failed',
      error instanceof Error ? error : new Error(String(error)),
    );
    registry = null;
  }

  if (!registry) {
    return (
      <div className="min-h-screen bg-[var(--bg-body)] flex items-center justify-center p-6">
        <p className="text-base text-[var(--text-secondary)]">
          The snapshot registry is temporarily unavailable — please try again shortly.
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--bg-body)]">
      <main className="mx-auto max-w-3xl px-4 py-10 space-y-8">
        <header className="flex items-center gap-3">
          <Database className="h-6 w-6 text-[var(--text-primary)]" aria-hidden="true" />
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">XDC Snapshot Registry</h1>
            <p className="text-xs text-[var(--text-tertiary)]">
              Official chain snapshots and bootstrap bundles for fast node setup
            </p>
          </div>
        </header>

        {!registry.storageReady && (
          <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-5 py-4 text-sm text-amber-500">
            Snapshot watchdog storage is not initialized yet — apply migration 138 to start
            collecting freshness data.
          </p>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {registry.entries.map((entry) => (
            <SnapshotCard key={entry.network} entry={entry} />
          ))}
        </div>

        <section aria-label="Bootstrap a node" className="space-y-3">
          <h2 className="text-sm font-medium text-[var(--text-primary)] px-1">Bootstrap a node</h2>
          <div className="rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] px-5 py-4 space-y-3">
            <p className="text-sm text-[var(--text-secondary)]">
              Each network has a bootstrap bundle endpoint that returns the snapshot URL, its
              freshness state, and a ready-to-run script that downloads and extracts the snapshot
              into the node data directory:
            </p>
            <pre className="overflow-x-auto rounded-xl bg-[var(--bg-body)] px-4 py-3 text-xs text-[var(--text-secondary)]">
{`# Fetch the bundle descriptor (JSON)
curl -fsSL "<ORIGIN>/api/v1/snapshots/bootstrap?network=mainnet"

# Download the ready-to-run bootstrap script
curl -fsSL -OJ "<ORIGIN>/api/v1/snapshots/bootstrap?network=mainnet&format=script"
XDC_DATADIR=/path/to/datadir bash xdc-mainnet-bootstrap.sh`}
            </pre>
            <p className="text-xs text-[var(--text-tertiary)]">
              Stop the node before extracting. The script honours the XDC_DATADIR environment
              variable and defaults to ~/.XDC/&lt;network&gt;.
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
