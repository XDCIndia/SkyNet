'use client';

/**
 * Client CVE Alert — Issue #705
 *
 * Two rendering modes driven by the optional `nodeId` prop:
 *   - fleet mode (no nodeId): fleet-wide banner on the fleet page when any
 *     node runs a client build matching the CVE registry; critical styling
 *     when an exploitable/consensus-breaking build is present.
 *   - node mode (nodeId set): per-node flag on the node detail page listing
 *     the CVEs that node's reported build is affected by.
 *
 * Polls GET /api/v1/clients/cves every 60s and renders nothing while the
 * fleet/node is clean, the request fails, or migration 147 has not been
 * applied yet.
 */

import React, { useEffect, useState } from 'react';
import { ShieldAlert, ExternalLink } from 'lucide-react';

interface CveFlag {
  id: string;
  severity: 'critical' | 'warning';
  exploitable: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
}

interface NodeFlags {
  nodeId: string;
  nodeName: string;
  clientVersion: string | null;
  flags: CveFlag[];
}

interface RegistryEntry {
  id: string;
  title: string;
  fixedIn: string;
  advisoryUrl: string;
}

interface FleetSummary {
  nodesAffected: number;
  nodesExploitable: number;
  maxSeverity: 'critical' | 'warning' | null;
  byCve: Array<{ id: string; severity: 'critical' | 'warning'; exploitable: boolean; nodes: number }>;
}

interface CvesResponse {
  storageReady: boolean;
  registry: RegistryEntry[];
  summary: FleetSummary;
  nodes: NodeFlags[];
}

const POLL_INTERVAL_MS = 60_000;

export default function ClientCveAlert({ nodeId }: { nodeId?: string }) {
  const [data, setData] = useState<CvesResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const url = nodeId
          ? `/api/v1/clients/cves?nodeId=${encodeURIComponent(nodeId)}`
          : '/api/v1/clients/cves';
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) return;
        const body = await res.json();
        if (!cancelled && body?.success) setData(body.data as CvesResponse);
      } catch {
        // banner is best-effort; a failed poll must never break the page
      }
    };
    load();
    const interval = setInterval(load, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [nodeId]);

  if (!data || !data.storageReady) return null;

  const registry = new Map(data.registry.map((e) => [e.id, e]));

  // ── Per-node flag (node detail page) ────────────────────────────────
  if (nodeId) {
    const node = data.nodes[0];
    if (!node || node.flags.length === 0) return null;
    const critical = node.flags.some((f) => f.severity === 'critical');
    return (
      <div
        role="alert"
        className={`rounded-xl border p-4 ${
          critical
            ? 'border-[var(--critical)] bg-[var(--critical)]/10'
            : 'border-[var(--warning)] bg-[var(--warning)]/10'
        }`}
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className={`w-5 h-5 mt-0.5 shrink-0 ${critical ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}`} />
          <div className="space-y-1 text-sm">
            <p className={`font-medium ${critical ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}`}>
              {critical ? 'Exploitable client build' : 'Vulnerable client build'}
              {node.clientVersion ? ` — ${node.clientVersion}` : ''}
            </p>
            <ul className="space-y-1 text-[var(--text-secondary)]">
              {node.flags.map((flag) => {
                const entry = registry.get(flag.id);
                return (
                  <li key={flag.id} className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono-nums">{flag.id}</span>
                    {entry && <span>— {entry.title} (fixed in {entry.fixedIn})</span>}
                    {entry && (
                      <a
                        href={entry.advisoryUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[var(--accent-blue)] hover:underline"
                      >
                        Advisory <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </div>
    );
  }

  // ── Fleet-wide banner (fleet page) ──────────────────────────────────
  const { summary } = data;
  if (summary.nodesAffected === 0) return null;
  const critical = summary.maxSeverity === 'critical';
  const topCves = summary.byCve.slice(0, 3).map((c) => c.id).join(', ');

  return (
    <div
      role="alert"
      className={`rounded-xl border p-4 ${
        critical
          ? 'border-[var(--critical)] bg-[var(--critical)]/10'
          : 'border-[var(--warning)] bg-[var(--warning)]/10'
      }`}
    >
      <div className="flex items-start gap-3">
        <ShieldAlert className={`w-5 h-5 mt-0.5 shrink-0 ${critical ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}`} />
        <div className="text-sm">
          <p className={`font-medium ${critical ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}`}>
            {summary.nodesExploitable > 0
              ? `${summary.nodesExploitable} node${summary.nodesExploitable === 1 ? '' : 's'} running an exploitable client build`
              : `${summary.nodesAffected} node${summary.nodesAffected === 1 ? '' : 's'} running a vulnerable client build`}
          </p>
          <p className="text-[var(--text-secondary)] mt-1">
            {topCves} — check the flagged nodes below and upgrade to a fixed build.
          </p>
        </div>
      </div>
    </div>
  );
}
