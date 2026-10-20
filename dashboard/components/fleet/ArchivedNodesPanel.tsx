'use client';

import { useCallback, useEffect, useState } from 'react';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { formatTimeAgo } from '@/lib/formatters';

interface ArchivedNode {
  id: string;
  name: string;
  role: string;
  client_type: string | null;
  last_heartbeat: string | null;
  archived_at: string;
}

interface Props {
  /** Called after a node is restored so the fleet list can refresh. */
  onRestored?: () => void;
}

/** Archived filter for the fleet page (#1154): hidden by default, with Restore. */
export default function ArchivedNodesPanel({ onRestored }: Props) {
  const [open, setOpen] = useState(false);
  const [nodes, setNodes] = useState<ArchivedNode[]>([]);
  const [afterDays, setAfterDays] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/fleet/archive', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      setNodes(json.data?.nodes ?? []);
      setAfterDays(json.data?.settings?.archiveEnabled ? json.data.settings.archiveAfterDays : null);
    } catch {
      /* panel is best-effort */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (id: string) => {
    try {
      const res = await fetchWithAdminAuth(`/api/v1/nodes/${id}/restore`, { method: 'POST' });
      setMessage(res.ok ? 'Node restored' : 'Restore failed');
      if (res.ok) {
        await load();
        onRestored?.();
      }
    } catch (err) {
      setMessage(err instanceof MissingAdminTokenError ? err.message : 'Restore failed');
    }
  };

  if (nodes.length === 0) return null;

  return (
    <section className="card-xdc" aria-label="Archived nodes">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between text-left text-sm font-medium text-[var(--text-primary)]"
      >
        <span>Archived nodes ({nodes.length})</span>
        <span className="text-xs text-[var(--text-secondary)]">
          {afterDays ? `silent over ${afterDays} days` : 'auto-archive off'}
        </span>
      </button>
      {open && (
        <ul className="mt-3 divide-y divide-[var(--border-subtle)]">
          {nodes.map((n) => (
            <li key={n.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <div>
                <span className="font-medium text-[var(--text-primary)]">{n.name}</span>
                <span className="ml-2 text-xs text-[var(--text-secondary)]">
                  {n.client_type ?? n.role} · last heartbeat {n.last_heartbeat ? formatTimeAgo(n.last_heartbeat) : 'never'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => restore(n.id)}
                aria-label={`Restore ${n.name}`}
                className="rounded-card border border-[var(--border-subtle)] px-2 py-1 text-xs font-medium text-[var(--text-primary)]"
              >
                Restore
              </button>
            </li>
          ))}
        </ul>
      )}
      {message && <p role="status" className="mt-2 text-xs text-[var(--text-secondary)]">{message}</p>}
    </section>
  );
}
