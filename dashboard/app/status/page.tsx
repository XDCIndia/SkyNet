import { Metadata } from 'next';
import { Activity, CheckCircle2, AlertTriangle, XCircle, HelpCircle, Megaphone } from 'lucide-react';
import { buildStatusPagePayload } from '@/lib/status-page';
import type { OverallStatus, PublicStatus, StatusPagePayload } from '@/lib/status-page';
import { getRecentStatusPageUpdates, type StatusPageUpdateRow } from '@/lib/incident-summaries';
import { logger } from '@/lib/logger';

/**
 * /status — public, unauthenticated network status page (issue #641).
 *
 * Auto-generated from consensus telemetry (per-network XDPoS probes) and
 * SkyNet pipeline telemetry via lib/status-page.ts. No session, no
 * WebSocket — server-rendered on every request against a 30 s in-process
 * cache. Standalone layout (no DashboardLayout): this surface is for the
 * public, not signed-in operators.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Network Status | XDC SkyNet',
  description: 'Live status of the XDC mainnet and apothem testnet, generated from consensus telemetry.',
};

const STATUS_PRESENTATION: Record<
  PublicStatus,
  { label: string; dot: string; text: string; Icon: typeof CheckCircle2 }
> = {
  operational: { label: 'Operational', dot: 'bg-emerald-500', text: 'text-emerald-500', Icon: CheckCircle2 },
  degraded_performance: { label: 'Degraded', dot: 'bg-amber-500', text: 'text-amber-500', Icon: AlertTriangle },
  partial_outage: { label: 'Partial outage', dot: 'bg-orange-500', text: 'text-orange-500', Icon: AlertTriangle },
  major_outage: { label: 'Major outage', dot: 'bg-red-500', text: 'text-red-500', Icon: XCircle },
  unknown: { label: 'Unknown', dot: 'bg-slate-400', text: 'text-slate-400', Icon: HelpCircle },
};

const OVERALL_BANNER: Record<OverallStatus, { label: string; classes: string }> = {
  operational: {
    label: 'All systems operational',
    classes: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
  },
  degraded_performance: {
    label: 'Some systems are degraded',
    classes: 'border-amber-500/40 bg-amber-500/10 text-amber-500',
  },
  partial_outage: {
    label: 'Partial outage in progress',
    classes: 'border-orange-500/40 bg-orange-500/10 text-orange-500',
  },
  major_outage: {
    label: 'Major outage in progress',
    classes: 'border-red-500/40 bg-red-500/10 text-red-500',
  },
};

function StatusBadge({ status }: { status: PublicStatus }) {
  const p = STATUS_PRESENTATION[status];
  return (
    <span className={`inline-flex items-center gap-2 text-sm font-medium ${p.text}`}>
      <span className={`h-2.5 w-2.5 rounded-full ${p.dot}`} aria-hidden="true" />
      {p.label}
    </span>
  );
}

function ComponentRow({
  name,
  description,
  status,
  detail,
}: {
  name: string;
  description: string;
  status: PublicStatus;
  detail: string | null;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-4">
      <div className="min-w-0">
        <p className="text-sm font-medium text-[var(--text-primary)]">{name}</p>
        <p className="text-xs text-[var(--text-tertiary)] truncate">
          {detail ?? description}
        </p>
      </div>
      <StatusBadge status={status} />
    </div>
  );
}

export default async function StatusPage() {
  let payload: StatusPagePayload | null = null;
  let updates: StatusPageUpdateRow[] = [];
  try {
    // #748: operator-published incident summaries render alongside the
    // auto-generated component statuses. getRecentStatusPageUpdates degrades
    // to [] on any failure.
    [payload, updates] = await Promise.all([
      buildStatusPagePayload(),
      getRecentStatusPageUpdates(5),
    ]);
  } catch (error) {
    // The public surface must never 500 a blank page — show a plain
    // unavailable message, same precedent as the share page (#500).
    logger.error(
      'status_page_payload_failed',
      error instanceof Error ? error : new Error(String(error)),
    );
    payload = null;
  }

  if (!payload) {
    return (
      <div className="min-h-screen bg-[var(--bg-body)] flex items-center justify-center p-6">
        <p className="text-base text-[var(--text-secondary)]">
          Network status is temporarily unavailable — please try again shortly.
        </p>
      </div>
    );
  }

  const banner = OVERALL_BANNER[payload.overall];
  const BannerIcon = STATUS_PRESENTATION[payload.overall].Icon;

  return (
    <div className="min-h-screen bg-[var(--bg-body)]">
      <main className="mx-auto max-w-3xl px-4 py-10 space-y-8">
        <header className="flex items-center gap-3">
          <Activity className="h-6 w-6 text-[var(--text-primary)]" aria-hidden="true" />
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">XDC Network Status</h1>
            <p className="text-xs text-[var(--text-tertiary)]">
              Generated from live consensus telemetry
            </p>
          </div>
        </header>

        <div
          role="status"
          className={`flex items-center gap-3 rounded-xl border px-5 py-4 ${banner.classes}`}
        >
          <BannerIcon className="h-5 w-5" aria-hidden="true" />
          <span className="text-sm font-medium">{banner.label}</span>
        </div>

        {updates.length > 0 && (
          <section aria-label="Incident updates">
            <div className="flex items-center gap-2 px-1 pb-2">
              <Megaphone className="h-4 w-4 text-[var(--text-tertiary)]" aria-hidden="true" />
              <h2 className="text-sm font-medium text-[var(--text-primary)]">Incident Updates</h2>
            </div>
            <div className="divide-y divide-[var(--border-card)] rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)]">
              {updates.map((u) => (
                <article key={u.id} className="px-5 py-4">
                  <div className="flex items-baseline justify-between gap-4">
                    <h3 className="text-sm font-medium text-[var(--text-primary)]">{u.title}</h3>
                    <time className="shrink-0 text-xs text-[var(--text-tertiary)]">
                      {new Date(u.published_at).toISOString()}
                    </time>
                  </div>
                  <p className="mt-1 whitespace-pre-line text-sm text-[var(--text-secondary)]">
                    {u.body}
                  </p>
                </article>
              ))}
            </div>
          </section>
        )}

        {payload.networks.map((network) => (
          <section key={network.network} aria-label={network.name}>
            <div className="flex items-center justify-between px-1 pb-2">
              <h2 className="text-sm font-medium text-[var(--text-primary)]">{network.name}</h2>
              <StatusBadge status={network.status} />
            </div>
            <div className="divide-y divide-[var(--border-card)] rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)]">
              {network.components.map((c) => (
                <ComponentRow
                  key={c.id}
                  name={c.name}
                  description={c.description}
                  status={c.status}
                  detail={c.detail}
                />
              ))}
            </div>
          </section>
        ))}

        <section aria-label="SkyNet platform">
          <div className="flex items-center justify-between px-1 pb-2">
            <h2 className="text-sm font-medium text-[var(--text-primary)]">SkyNet Platform</h2>
            <StatusBadge status={payload.platform.status} />
          </div>
          <div className="divide-y divide-[var(--border-card)] rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)]">
            {payload.platform.components.map((c) => (
              <ComponentRow
                key={c.id}
                name={c.name}
                description={c.description}
                status={c.status}
                detail={c.detail}
              />
            ))}
          </div>
        </section>

        <footer className="pt-2 text-center text-xs text-[var(--text-tertiary)]">
          Last updated {payload.generatedAt} · refreshes automatically every 30s ·{' '}
          powered by XDC SkyNet
        </footer>
      </main>
    </div>
  );
}
